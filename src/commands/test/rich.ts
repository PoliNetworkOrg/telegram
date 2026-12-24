import { PERMISSION } from "@/access/catalog"
import type { CommandAccess } from "@/commands/access"
import { CommandsCollection } from "@/lib/managed-commands"

// Supported tags: https://core.telegram.org/bots/api#rich-html-style
const html = String.raw`
<h2>Benvenuto in PoliNetwork</h2>
<p>Qui trovi <b>gruppi</b>, <i>regole</i> e <mark>novità</mark>.</p>

<h3>Per iniziare</h3>
<ul>
  <li><input type="checkbox" checked>Entra nel gruppo</li>
  <li><input type="checkbox">Leggi il regolamento</li>
</ul>

<table bordered striped>
  <caption>Gruppi di esempio</caption>
  <tr><th>Corso</th><th align="right">Membri</th></tr>
  <tr><td>Analisi 1</td><td align="right">1200</td></tr>
  <tr><td>Fisica</td><td align="right">850</td></tr>
</table>

<details>
  <summary>Regole principali</summary>
  <ol>
    <li>Niente spam</li>
    <li>Rispetta gli altri</li>
  </ol>
</details>

<tg-math-block>\int_0^1 x^2 \, dx = \frac{1}{3}</tg-math-block>

<tg-button-row align="center">
  <tg-button type="url" style="primary" url="https://polinetwork.org">Sito</tg-button>
  <tg-button type="copy_text" text="https://polinetwork.org">Copia link</tg-button>
</tg-button-row>

<hr/>
<footer>Messaggio inviato dal bot</footer>
`

export const testrich = new CommandsCollection<CommandAccess>("Test").createCommand({
  trigger: "test_rich",
  scope: "private",
  description: "Send a sample rich message",
  permissions: {
    requiredPermissions: [PERMISSION.moderateGlobal],
  },
  handler: async ({ context }) => {
    await context.api.sendRichMessage(context.chat.id, { html })
  },
})
