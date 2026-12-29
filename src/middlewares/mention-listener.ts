import type { Filter } from "grammy"
import { logReport } from "@/commands/report"
import { logger } from "@/logger"
import { type TelemetryContextFlavor, TrackedMiddleware } from "@/modules/telemetry"
import { explicitReply } from "@/utils/chat"
import { fmt } from "@/utils/format"
import { ephemeral } from "@/utils/messages"
import type { Context } from "@/utils/types"

type MentionContext<C extends Context> = Filter<C, "message:entities:mention">
export class MentionListener<C extends TelemetryContextFlavor<Context>> extends TrackedMiddleware<C> {
  constructor() {
    super("mention_listener")
    this.composer.on("message:entities:mention").filter(
      (ctx) => ctx.entities("mention").some((m) => m.text === "@admin"),
      (ctx) => this.handleReport(ctx)
    )
  }

  private async handleReport(ctx: MentionContext<C>) {
    await ctx.deleteMessage()
    const repliedTo = explicitReply(ctx.message)
    if (!repliedTo) {
      await ephemeral(
        ctx,
        fmt(({ b, n }) => [b`⚠️ Report not sent`, n`Write it again as a reply to the message you want to report.`], {
          sep: "\n",
        })
      )
      return
    }
    if (!repliedTo.from) {
      logger.error("report: no repliedTo.from field (the msg was sent in a channel)")
      return
    }

    await logReport(ctx, repliedTo)
  }
}
