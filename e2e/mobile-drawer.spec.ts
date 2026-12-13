import { expect, test } from "@playwright/test";

// A real built page with only synthetic API/document responses. In particular, do not
// force clicks: hit testing against the underlying sticky header is the regression.
for (const viewport of [{ width: 390, height: 844 }, { width: 1100, height: 800 }]) {
  test(`artifact drawer controls and overlays remain reachable at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.route("**/api/**", route => {
      const pathname = new URL(route.request().url()).pathname;
      let body: unknown;
      if (pathname.endsWith("/environment")) body = { artifactsBaseUrl: "https://artifacts.example", pageVersion: "fixture" };
      else if (pathname.endsWith("/models")) body = { models: [{ provider: "p", id: "m", key: "p/m", label: "Fixture model", levels: ["low", "high"] }] };
      else if (pathname === "/api/c/7") body = { conversationId: 7, chatKey: "web:fixture", name: "Fixture", model: "p/m", format: { model: "p/m", levels: ["low", "high"] } };
      else if (pathname.endsWith("/history")) body = { messages: [], atStart: true, reachedStart: true, before: 0 };
      else if (pathname.endsWith("/events/state")) body = { text: "", busy: false };
      else if (pathname.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
      else if (pathname.endsWith("/artifacts")) body = [{ key: "fixture/note.md", wrote: 1, edited: 0, markdown: true }];
      else if (pathname.endsWith("/comments")) body = [];
      else return route.fulfill({ status: 404, body: "Unexpected fixture request: " + pathname });
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.route("https://artifacts.example/**", route => route.fulfill({
      contentType: "text/html", body: "<!doctype html><p>Synthetic artifact</p>",
      headers: { "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "cross-origin" },
    }));
    await page.goto("/7/");
    await page.locator("#artifacts-toggle").click();
    await page.locator("#artifact-list li").click();
    await expect(page.locator("#artifacts-title")).toHaveText("note.md");
    const back = page.locator("#artifacts-back");
    await expect(back).toBeVisible();
    const hit = await back.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    expect(hit, "drawer Back, not the conversation Back beneath it, owns this hit area").toBe(true);

    // The drawer's own overlay still wins above its document and can take focus.
    await page.locator("#comment-fab").click();
    await page.locator("#comment-text").click();
    await expect(page.locator("#comment-text")).toBeFocused();
    await testInfo.attach(`drawer-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });
    await page.locator("#comment-cancel").click();
    await back.click();
    await expect(page.locator("#artifacts-title")).toHaveText("Artifacts");
    expect(new URL(page.url()).pathname).toBe("/7/");

    if (viewport.width > 640) {
      const drawer = (await page.locator("#artifacts").boundingBox())!;
      const conversation = (await page.locator("#app").boundingBox())!;
      expect(conversation.x + conversation.width).toBeLessThanOrEqual(drawer.x + 1);
      // Desktop's global picker remains usable alongside the drawer, not trapped below it.
      await page.locator("#send-menu").click();
      await expect(page.locator("#picker")).toBeVisible();
      await page.locator("#picker-levels .item").first().click();
      await expect(page.locator("#picker-levels .item").first()).toHaveClass(/staged/);
      await expect(page.locator("#picker-apply")).toBeEnabled();
      await page.keyboard.press("Escape");
    }
    await page.locator("#artifacts-close").click();
    await expect(page.locator("#artifacts")).toBeHidden();
    await page.locator("#send-menu").click();
    await expect(page.locator("#picker")).toBeVisible();
    await page.locator("#picker-levels .item").first().click();
    await expect(page.locator("#picker-levels .item").first()).toHaveClass(/staged/);
    await expect(page.locator("#picker-apply")).toBeEnabled();
  });
}
