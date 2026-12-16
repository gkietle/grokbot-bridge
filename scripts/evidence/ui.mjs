// Usage: node ui.mjs <png or -> action...
// Drives the headless Chrome on 127.0.0.1:$GB03_CDP_PORT that setup.sh started, one kept page.
// playwright-core comes from $GB03_ROOT/pw (setup.sh installs it there). Actions:
//   goto=<url> click=<text> clicklast=<text> role=<role>:<name> fill=<placeholder or label>|<value>
//   filllast=<placeholder>|<value> rowclick=<row text>|<button text> scroll=<text> press=<key>
//   tryclick=<text> (clicks it if it shows within 4 s, else goes on) wait=<ms>
//   text[=<chars>] (prints body text) eval=<js>
import { statSync } from "node:fs";
import { createRequire } from "node:module";

const root = process.env.GB03_ROOT ?? "/tmp/gb03-evidence";
// Code loads from $GB03_ROOT/pw: the folder must be this user's own, closed to everyone else.
const folder = statSync(root);
if (folder.uid !== process.getuid() || (folder.mode & 0o077) !== 0) {
  console.error(`${root} must be a folder you own with mode 700`);
  process.exit(2);
}
const { chromium } = createRequire(`${root}/pw/`)("playwright-core");
const [, , png, ...actions] = process.argv;
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.GB03_CDP_PORT ?? 9333}`);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? (await context.newPage());
await page.setViewportSize({ width: 1440, height: 960 });
for (const action of actions) {
  const at = action.indexOf("=");
  const [verb, arg] = at < 0 ? [action, ""] : [action.slice(0, at), action.slice(at + 1)];
  if (verb === "goto") await page.goto(arg, { waitUntil: "networkidle" });
  else if (verb === "click") await page.getByText(arg, { exact: true }).first().click({ timeout: 8000 });
  else if (verb === "tryclick") await page.getByText(arg, { exact: true }).first().click({ timeout: 4000 }).catch(() => {});
  else if (verb === "clicklast") await page.getByText(arg, { exact: true }).last().click({ timeout: 8000 });
  else if (verb === "role") { const [role, name] = arg.split(":"); await page.getByRole(role, { name, exact: true }).first().click({ timeout: 8000 }); }
  else if (verb === "fill") { const [label, value] = arg.split("|"); const byPlaceholder = page.getByPlaceholder(label, { exact: true }); await ((await byPlaceholder.count()) ? byPlaceholder.first() : page.getByLabel(label, { exact: true }).first()).fill(value, { timeout: 8000 }); }
  else if (verb === "filllast") { const [label, value] = arg.split("|"); await page.getByPlaceholder(label, { exact: true }).last().fill(value, { timeout: 8000 }); }
  else if (verb === "rowclick") { const [row, button] = arg.split("|"); await page.locator("div").filter({ hasText: row }).filter({ has: page.getByText(button, { exact: true }) }).last().getByText(button, { exact: true }).click({ timeout: 8000 }); }
  else if (verb === "scroll") await page.getByText(arg, { exact: true }).first().scrollIntoViewIfNeeded();
  else if (verb === "press") await page.keyboard.press(arg);
  else if (verb === "wait") await page.waitForTimeout(Number(arg));
  else if (verb === "text") console.log((await page.evaluate("document.body.innerText")).slice(0, Number(arg) || 3000));
  else if (verb === "eval") console.log(JSON.stringify(await page.evaluate(arg)));
  await page.waitForTimeout(500);
}
await page.waitForTimeout(800);
if (png !== "-") await page.screenshot({ path: png });
console.log("url:", page.url());
await browser.close().catch(() => {});
