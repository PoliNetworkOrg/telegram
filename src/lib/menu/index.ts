import { Composer, type Context, type Filter, InlineKeyboard, type MiddlewareObj } from "grammy"
import { nanoid } from "nanoid"

import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"
import { logger } from "@/logger"
import { redis } from "@/redis"
import { nanohash } from "@/utils/crypto"
import { KeyedQueue } from "@/utils/keyed-queue"
import type { MaybePromise } from "@/utils/types"

const MENU_DATA_TTL_SECONDS = 60 * 60 * 24 * 30
const CONSTANTS = {
  prefix: "menugen",
  maxRows: 100,
  maxCols: 12,
  hashLen: 16,
  padLen: 3,
}

export type CallbackCtx<C extends Context> = Filter<C, "callback_query:data">
type Callback<T, C extends Context> = (params: {
  data: T
  ctx: CallbackCtx<C>
}) => MaybePromise<{ deleteData?: boolean; feedback?: string; newData?: T } | null>

type MenuButton<T, C extends Context> = {
  text: string
  cb: Callback<T, C>
}

/** The id of the user the buttons act on, or `null` when it cannot be told from the data. */
type GetTarget<T> = (data: T) => number | null

type MenuOptions = {
  ttlSeconds?: number
}

type PressOutcome =
  | { status: "done"; feedback?: string }
  /** The data was consumed by an earlier press, or expired. */
  | { status: "gone" }
  /** The data cannot be read now, but may still be there. */
  | { status: "unavailable" }

class Menu<T, C extends Context = Context> {
  private dataStorage: RedisFallbackAdapter<T>

  constructor(
    private hashedId: string,
    private getTarget: GetTarget<T>,
    private items: MenuButton<T, C>[][],
    public onExpiredButtonPress?: Callback<null, C>,
    options: MenuOptions = {}
  ) {
    this.dataStorage = new RedisFallbackAdapter({
      redis,
      prefix: `menu-data:${this.hashedId}`,
      ttl: options.ttlSeconds ?? MENU_DATA_TTL_SECONDS,
    })
  }

  async generateKeyboard(data: T): Promise<InlineKeyboard> {
    // this Id is unique to the message to which the inlineKeyboard is attached
    // this means that it is unique to the message itself
    const keyboardId = nanoid(CONSTANTS.hashLen)
    await this.dataStorage.write(keyboardId, data)

    const keyboard = new InlineKeyboard()
    this.items.forEach((row, rowIndex) => {
      row.forEach((item, colIndex) => {
        // TODO: add possibility to add non-callback buttons, like url
        const callbackId = MenuGenerator.toCallbackId(this.hashedId, rowIndex, colIndex, keyboardId)

        if (callbackId) keyboard.text(item.text, callbackId)
      })

      if (rowIndex < this.items.length - 1) keyboard.row()
    })
    return keyboard
  }

  getButton(row: number, col: number): MenuButton<T, C> | undefined {
    return this.items[row]?.[col]
  }

  /** Runs a button when no other action on the same target is running. */
  async press(
    button: MenuButton<T, C>,
    ctx: CallbackCtx<C>,
    keyboardId: string,
    targets: KeyedQueue
  ): Promise<PressOutcome> {
    const data = await this.dataStorage.read(keyboardId)
    if (!data) return this.missingData()

    const target = this.getTarget(data)
    const key = target === null ? `keyboard:${keyboardId}` : `user:${target}`
    return await targets.run(key, () => this.act(button, ctx, keyboardId))
  }

  /**
   * Works like a database transaction: it reads the current data, acts on it and saves the outcome. If the callback
   * throws nothing is saved, so the button can be pressed again.
   */
  private async act(button: MenuButton<T, C>, ctx: CallbackCtx<C>, keyboardId: string): Promise<PressOutcome> {
    const data = await this.dataStorage.read(keyboardId)
    if (!data) return this.missingData()

    const result = await button.cb({ data, ctx })
    try {
      if (result?.newData) await this.dataStorage.write(keyboardId, result.newData)
      if (result?.deleteData) await this.dataStorage.delete(keyboardId)
    } catch (error) {
      // the action has already run, reporting it as failed would invite to repeat it
      logger.error({ err: error, keyboardId }, "[MenuGen] Cannot save the outcome of an action")
    }
    return { status: "done", feedback: result?.feedback }
  }

  private missingData(): PressOutcome {
    return { status: this.dataStorage.ready() ? "gone" : "unavailable" }
  }
}

export class MenuGenerator<C extends Context> implements MiddlewareObj<C> {
  private static instance: MenuGenerator<Context> | null = null
  static getInstance<C extends Context>(): MenuGenerator<C> {
    if (!MenuGenerator.instance) {
      MenuGenerator.instance = new MenuGenerator<Context>()
    }
    return MenuGenerator.instance as unknown as MenuGenerator<C>
  }

  static toCallbackId(menuHash: string, row: number, col: number, keyboardId: string): string | null {
    if (menuHash.length !== CONSTANTS.hashLen) return null
    if (row > CONSTANTS.maxRows || col > CONSTANTS.maxCols) {
      logger.warn({ row, col }, "[MenuGen] Asking to create a callbackId with row or col too high!")
      return null
    }

    const paddedRow = row.toString().padStart(CONSTANTS.padLen, "0")
    const paddedCol = col.toString().padStart(CONSTANTS.padLen, "0")
    return `${CONSTANTS.prefix}:${menuHash}:${paddedRow}:${paddedCol}:${keyboardId}`
  }

  static fromCallbackId(
    callbackData: string
  ): { menuHash: string; row: number; col: number; keyboardId: string } | null {
    const parts = callbackData.split(":")
    if (parts.length !== 5) return null

    const [_, menuHash, rowStr, colStr, keyboardId] = parts
    if (
      menuHash.length !== CONSTANTS.hashLen ||
      keyboardId.length !== CONSTANTS.hashLen ||
      rowStr.length !== CONSTANTS.padLen ||
      colStr.length !== CONSTANTS.padLen
    )
      return null

    const row = parseInt(rowStr, 10)
    const col = parseInt(colStr, 10)
    if (Number.isNaN(row) || Number.isNaN(col)) return null

    return { menuHash, row, col, keyboardId }
  }

  /**
   * Shows the outcome of a button press, on a best-effort basis: Telegram refuses the answer once the query is too
   * old, but by then the callback has already run and its outcome must stand.
   */
  private static async answer(
    ctx: CallbackCtx<Context>,
    options: Parameters<Context["answerCallbackQuery"]>[0]
  ): Promise<void> {
    await ctx.answerCallbackQuery(options).catch((error: unknown) => {
      logger.warn({ err: error }, "[MenuGen] Cannot answer the callback query")
    })
  }

  private composer: Composer<C> = new Composer<C>()
  private menus: Map<string, Menu<unknown>> = new Map()
  /**
   * One queue per target. It can live in memory because a single instance of the bot receives the updates, and a
   * press left pending by a restart must not run later on its own.
   */
  private targets = new KeyedQueue()

  private constructor() {
    this.composer.on("callback_query:data", async (ctx, next) => {
      // Handle callback query
      const callbackData = ctx.callbackQuery.data
      if (!callbackData.startsWith(CONSTANTS.prefix)) return next()

      const parsed = MenuGenerator.fromCallbackId(callbackData)
      if (!parsed) return next()

      const { menuHash, row, col, keyboardId } = parsed
      const menu = this.menus.get(menuHash)
      if (!menu) return next()

      const startedAt = Date.now()
      const logContext = {
        menuHash,
        row,
        col,
        messageId: ctx.callbackQuery.message?.message_id,
      }
      logger.debug(logContext, "[MenuGen] Calling menu callback")

      try {
        const button = menu.getButton(row, col)
        const outcome: PressOutcome = button
          ? await menu.press(button, ctx, keyboardId, this.targets)
          : { status: "gone" }
        await MenuGenerator.showOutcome(ctx, menu, outcome)
      } catch (error) {
        logger.error({ err: error, ...logContext }, "[MenuGen] Menu callback failed")
        await MenuGenerator.answer(ctx, { text: "⁉️ Something went wrong, try again", show_alert: true })
      } finally {
        logger.debug({ ...logContext, durationMs: Date.now() - startedAt }, "[MenuGen] Menu callback finished")
      }
    })
  }

  private static async showOutcome(
    ctx: CallbackCtx<Context>,
    menu: Menu<unknown>,
    outcome: PressOutcome
  ): Promise<void> {
    switch (outcome.status) {
      case "done":
        return await MenuGenerator.answer(ctx, { text: outcome.feedback })
      case "unavailable":
        return await MenuGenerator.answer(ctx, {
          text: "⏳ Temporarily unavailable, try again shortly",
          show_alert: true,
        })
      case "gone": {
        await ctx.editMessageReplyMarkup().catch(() => {})
        const result = await menu.onExpiredButtonPress?.({ data: null, ctx })
        return await MenuGenerator.answer(ctx, {
          text: result?.feedback ?? "This button is no longer available",
          show_alert: true,
        })
      }
    }
  }

  /**
   * Creates an inline keyboard in which buttons have specific callbacks.
   *
   * Presses run like database transactions: two actions on the same target never overlap, even from different
   * buttons, messages or menus, and each one finds the data left by the previous ones. A callback that settles the
   * matter must return `deleteData`, or record it in `newData`, so that a press already waiting in the queue knows.
   *
   * @typeParam T - The type of the data associated with each menu instance.
   * @param id - A unique identifier for the menu, used to generate a hash for distinguishing different menus.
   * @param getTarget - Returns the user the buttons act on, given the menu data.
   * @param items - A 2D array representing the grid layout of the menu buttons, where
   *   each inner array is a row of button with an object specifying its text and callback.
   *   The callback has access to the menu data and to the callbackQuery context, returns
   *   an optional string to display a specific alert to the user.
   * @param onExpiredButtonPress - Optional callback executed when a button is pressed but the
   *   associated data is no longer available (e.g., expired, or deleted by an earlier press). Returns an optional
   *   string if you want to display a specific alert to the user.
   * @param options - Optional callback-data retention in seconds.
   * @returns A function that, given data of type T, returns a Promise resolving to an InlineKeyboard.
   */
  create<T>(
    id: string,
    getTarget: GetTarget<T>,
    items: MenuButton<T, C>[][],
    onExpiredButtonPress?: Callback<null, C>,
    options?: MenuOptions
  ): (data: T) => Promise<InlineKeyboard> {
    const hash = nanohash(id, CONSTANTS.hashLen)
    if (this.menus.has(hash)) {
      // not the best solution, but it works
      throw new Error(`[MenuGen] Menu with id ${id} already exists`)
    }

    const menu = new Menu<T, C>(hash, getTarget, items, onExpiredButtonPress, options)
    this.menus.set(hash, menu as Menu<unknown>)
    return (data: T) => menu.generateKeyboard(data)
  }

  middleware() {
    return this.composer.middleware()
  }
}
