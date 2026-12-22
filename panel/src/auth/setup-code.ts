import { randomInt } from "node:crypto";

// Kode setup sekali pakai (XXXX-XXXX) untuk membuat admin pertama, menambah user, atau mengatur ulang user.
// Huruf yang mudah tertukar (0/O, 1/I) tidak dipakai.
export const SETUP_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const SETUP_CODE_MINUTES = 60;
export const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;

const LENGTH = 8;

/** 8 huruf acak (40 bit) dari alfabet, ditulis XXXX-XXXX. */
export function generateSetupCode(): string {
  let letters = "";
  for (let i = 0; i < LENGTH; i++)
    letters += SETUP_CODE_ALPHABET[randomInt(SETUP_CODE_ALPHABET.length)];
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

/** Buang spasi dan "-", jadikan huruf besar; null kalau bukan 8 huruf dari alfabet. */
export function normalizeSetupCode(input: string): string | null {
  const letters = input.replace(/[\s-]/g, "").toUpperCase();
  if (letters.length !== LENGTH) return null;
  for (const letter of letters) if (!SETUP_CODE_ALPHABET.includes(letter)) return null;
  return letters;
}
