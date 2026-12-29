// Bantuan menyiapkan peringatan Telegram. Di server:
//   sudo shiplite exec panel node dist/cli/telegram.js chats   → chat ID dari pesan yang dikirim ke bot
//   sudo shiplite exec panel node dist/cli/telegram.js test    → kirim pesan tes ke TELEGRAM_CHAT_ID
// Token bot tidak pernah dicetak.
import { ConfigError, parseConfig } from "../config.js";
import { createTelegram, NotifyError } from "../notify.js";

const command = process.argv[2];
if (command !== "chats" && command !== "test") {
  console.error("Pemakaian: node dist/cli/telegram.js chats | test");
  process.exit(1);
}

try {
  const config = parseConfig(process.env);
  if (!config.telegram) {
    console.error(
      "TELEGRAM_BOT_TOKEN belum diisi. Buat bot melalui @BotFather, lalu: sudo shiplite env panel",
    );
    process.exit(1);
  }
  const telegram = createTelegram(config.telegram.token);

  if (command === "chats") {
    const chats = await telegram.recentChats();
    if (chats.length === 0) {
      console.log(
        "Belum ada pesan ke bot. Buka bot di Telegram, kirim /start, lalu jalankan perintah ini lagi.",
      );
    } else {
      console.log("Chat yang baru mengirim pesan ke bot:");
      for (const chat of chats) console.log(`  ${chat.id}  (${chat.type}: ${chat.name})`);
      console.log(
        "\nIsi TELEGRAM_CHAT_ID dengan ID chat kamu (sudo shiplite env panel), lalu: sudo shiplite restart panel",
      );
    }
  } else {
    if (!config.telegram.chatId) {
      console.error(
        "TELEGRAM_CHAT_ID belum diisi. Cari terlebih dahulu dengan: node dist/cli/telegram.js chats",
      );
      process.exit(1);
    }
    await telegram.sendTo(
      config.telegram.chatId,
      "🔔 Tes dari panel server (CLI). Peringatan server akan masuk ke chat ini.",
    );
    console.log("Pesan tes terkirim. Periksa Telegram.");
  }
} catch (error) {
  console.error(
    error instanceof ConfigError || error instanceof NotifyError ? error.message : error,
  );
  process.exit(1);
}
