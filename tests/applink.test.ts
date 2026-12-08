import { test } from "node:test";
import assert from "node:assert/strict";
import { androidIntent } from "../src/lib/applink.ts";

const url = "astrolokal://ExpertProfileInfoScreen?id=10085";
const store = "https://play.google.com/store/apps/details?id=com.astrolokal.astrology";
const chrome = "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36";

test("Android browsers get an intent link to the same screen, with the store as fallback", () => {
  assert.equal(androidIntent(url, store, chrome),
    `intent://ExpertProfileInfoScreen?id=10085#Intent;scheme=astrolokal;package=com.astrolokal.astrology;S.browser_fallback_url=${encodeURIComponent(store)};end`);
});

test("iPhone, WebViews and web links keep the link as it is", () => {
  assert.equal(androidIntent(url, store, "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), null);
  assert.equal(androidIntent(url, store, "Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36"), null);
  assert.equal(androidIntent("https://x.test/app", store, chrome), null);
});
