// The screens, end to end in a browser (ROADMAP 5-E): the service runs with the fake LLM
// and the fixture artifact, so every generated text is synthetic and nothing leaves this
// machine. Each test uses its own theme, so tests never pick another's draft.
import { expect, type Page, test } from "@playwright/test";
import { activeArtifact } from "./seed.ts";

test.beforeAll(async ({ request }) => {
  await activeArtifact(request);
});

async function newDraft(page: Page, theme: string) {
  await page.goto("/#/new");
  await page.getByLabel("テーマ").fill(theme);
  await page.getByRole("button", { name: "下書きを作って企画へ進む" }).click();
  await expect(page).toHaveURL(/#\/drafts\/dr_/);
  await expect(page.getByRole("heading", { name: "企画・タイトル" })).toBeVisible();
}

/** the mark on a version made from an older brief, plan or outline */
const staleBadge = (page: Page) => page.locator("main .badge").filter({ hasText: /^古い$/ });

/** the version shown above the body */
const version = (page: Page) => page.locator("main .badge").filter({ hasText: /^v\d+$/ });

test("a one-line theme becomes an approved body, then a completed article", async ({ page }) => {
  await page.goto("/#/");
  await page.getByLabel(/何について書きますか/).fill("駅前のパン屋の話");
  await page.getByRole("button", { name: "本文まで作る" }).click();
  await expect(page).toHaveURL(/\/body$/, { timeout: 30_000 });
  await expect(page.getByText("採用中（承認済み）")).toBeVisible();
  const id = page.url().match(/drafts\/(dr_\w+)/)![1];

  await page.getByRole("link", { name: "完成へ進む →" }).click();
  await page.getByRole("button", { name: "✓ 完成にする" }).click();
  await expect(page.getByText("記事は完成しています")).toBeVisible();
  // はてなブログの鍵がないので、送るボタンは出ない
  await expect(page.getByRole("button", { name: "はてなブログに送る…" })).toHaveCount(0);

  await page.goto("/#/");
  const done = page.getByRole("heading", { name: "完成" }).locator("..");
  await expect(done.locator(`a[href="#/drafts/${id}"]`)).toContainText("駅前のパン屋の話");
});

test("stages open only after the one before is approved", async ({ page }) => {
  await newDraft(page, "ベランダでミニトマトを育てた話");
  // 構成 is not reachable before a plan is approved
  await expect(page.getByTitle("前の段階を決めると開きます").first()).toBeVisible();

  await page.getByRole("button", { name: "企画案を出す" }).click();
  await expect(page.getByRole("button", { name: "この企画にする" })).toHaveCount(3);
  await page.getByRole("button", { name: "この企画にする" }).first().click();

  await expect(page.getByRole("heading", { name: "構成" })).toBeVisible();
  await page.getByRole("button", { name: "構成を作る" }).click();
  await page.getByRole("button", { name: "この構成にする" }).click();

  await expect(page.getByRole("heading", { name: "本文" })).toBeVisible();
  await page.getByRole("button", { name: "本文を書く" }).click();
  await page.getByRole("button", { name: "この本文にする" }).click();
  await expect(page.getByText("採用中（承認済み）")).toBeVisible();
  await expect(version(page)).toHaveText("v1");
});

test("a paragraph edited by hand or moved becomes a new version", async ({ page }) => {
  await newDraft(page, "古いノートパソコンを直した話");
  await page.getByRole("button", { name: "企画 → 構成 → 本文をまとめて作る" }).click();
  await expect(page).toHaveURL(/\/body$/, { timeout: 30_000 });

  await page.getByTitle("この段落を直接書き換える").first().click();
  await page.locator("main textarea").first().fill("手で書き直した一文です。");
  await page.getByRole("button", { name: "保存（新しい版）" }).click();
  await expect(version(page)).toHaveText("v2");
  await expect(page.getByText("手で書き直した一文です。")).toBeVisible();

  const down = page.getByTitle(/ひとつ下へ（新しい版）/).first();
  await expect(down).toBeEnabled();
  await down.click();
  await expect(version(page)).toHaveText("v3");
});

test("changing the brief marks the approved plan as out of date", async ({ page }) => {
  await newDraft(page, "冬の朝のランニング");
  await page.getByRole("button", { name: "企画案を出す" }).click();
  await page.getByRole("button", { name: "この企画にする" }).first().click();
  await expect(page.getByRole("heading", { name: "構成" })).toBeVisible();
  await page.goto(page.url().replace(/(#\/drafts\/dr_\w+).*/, "$1/plan"));
  await expect(page.getByText("採用中（承認済み）")).toBeVisible();
  await expect(staleBadge(page)).toHaveCount(0);

  await page.goto(page.url().replace(/(#\/drafts\/dr_\w+).*/, "$1/brief"));
  await page.getByRole("button", { name: "依頼を変える" }).click();
  await page.getByLabel("テーマ").fill("冬の朝のランニングと防寒");
  await page.getByRole("button", { name: "依頼を変える" }).click();

  await page.goto(page.url().replace(/(#\/drafts\/dr_\w+).*/, "$1/plan"));
  await expect(staleBadge(page).first()).toBeVisible();
});

test("the format chosen in settings stays after a reload", async ({ page, request }) => {
  await page.goto("/#/settings");
  const format = async () => ((await (await request.get("/api/settings")).json()) as { format: string }).format;
  // the radio follows the saved settings, so it turns on once the save is done
  await page.getByRole("radio", { name: /はてな記法/ }).click();
  await expect(page.getByRole("radio", { name: /はてな記法/ })).toBeChecked();
  await expect.poll(format).toBe("hatena");
  await page.reload();
  await expect(page.getByRole("radio", { name: /はてな記法/ })).toBeChecked();
  await page.getByRole("radio", { name: /Markdown/ }).click();
  await expect(page.getByRole("radio", { name: /Markdown/ })).toBeChecked();
  await expect.poll(format).toBe("markdown");
});

test("the library finds articles by keyword", async ({ page }) => {
  await page.goto("/#/library");
  await page.getByPlaceholder("キーワードで探す（空なら新しい順）").fill("銭湯");
  await page.getByRole("button", { name: "探す" }).click();
  await expect(page.getByRole("button", { name: "銭湯の話" })).toBeVisible();
  await expect(page.getByRole("button", { name: "登山の話" })).toHaveCount(0);
});
