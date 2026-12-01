#!/usr/bin/env node
/**
 * 算一个跟 src/lib/auth.ts 完全一致的 scrypt 密码哈希，用来在 SQL 里手工建第一个管理员。
 *
 * 用法：
 *   node scripts/hash-password.mjs '你的密码'
 *   # → scrypt$16384$8$1$<盐>$<哈希>
 *
 * 为什么要有这个脚本：自助注册已关闭，第一个管理员总得有人来建；
 * 密码哈希不能让管理员手搓，这里单独跑一次就好。
 * 参数必须和 auth.ts 的 SCRYPT_N / R / P 对齐，改了那边记得同步这里。
 */
import { scryptSync, randomBytes } from "node:crypto";

const pw = process.argv[2];
if (!pw) {
  console.error("用法: node scripts/hash-password.mjs '你的密码'");
  process.exit(1);
}
if (pw.length < 8) {
  console.error("密码至少 8 位（跟后端校验保持一致）");
  process.exit(1);
}

const N = 16_384, r = 8, p = 1, KEYLEN = 64;
const salt = randomBytes(16);
const key = scryptSync(pw, salt, KEYLEN, { N, r, p, maxmem: 64 * 1024 * 1024 });
console.log(`scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`);
