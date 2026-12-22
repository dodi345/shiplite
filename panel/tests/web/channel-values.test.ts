import { expect, it } from "vitest";
import { setEnvValue } from "../../../engine/lib/envfile.js";
import { withNotifications } from "../../src/config.js";
import { valuesProblem } from "../../web/src/lib/channel-values";

const TOKEN = `123456789:${"A".repeat(35)}`;
const telegram = (chatId: string) => ({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: chatId });

it("a chat ID equal to the number in the token is the bot itself: refused before anything is sent", () => {
  expect(valuesProblem("telegram", telegram("123456789"))).toEqual({
    key: "TELEGRAM_CHAT_ID",
    text: expect.stringContaining("ID bot"),
  });
  expect(valuesProblem("telegram", telegram("1234567890"))).toBeNull();
});

it("an account ID and a group ID are accepted by the form, the server and the engine's .env rule", () => {
  for (const chatId of ["987654321", "-1001234567890", "-4123456789"]) {
    expect(valuesProblem("telegram", telegram(chatId))).toBeNull();
    expect(withNotifications(null, telegram(chatId)).telegram).toEqual({ token: TOKEN, chatId });
    const env = setEnvValue("ALERT_TIMEZONE=Asia/Jakarta\n", "TELEGRAM_CHAT_ID", chatId);
    expect(env).toBe(`ALERT_TIMEZONE=Asia/Jakarta\nTELEGRAM_CHAT_ID=${chatId}\n`);
  }
});

it("the first wrong value is named, in the order of the form", () => {
  expect(valuesProblem("telegram", {})?.key).toBe("TELEGRAM_BOT_TOKEN");
  expect(valuesProblem("telegram", telegram("@saya"))?.key).toBe("TELEGRAM_CHAT_ID");
  expect(valuesProblem("discord", { DISCORD_WEBHOOK_URL: "https://example.com" })?.key).toBe(
    "DISCORD_WEBHOOK_URL",
  );
  expect(
    valuesProblem("heartbeat", { HEALTHCHECKS_PING_URL: "https://hc-ping.com/contoh" }),
  ).toBeNull();
});
