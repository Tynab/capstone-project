import { test } from "node:test";
import assert from "node:assert/strict";
import { loadFileEnv } from "./fileEnv.js";

const fakeRead = (files) => (p) => {
  if (!(p in files)) throw new Error(`ENOENT ${p}`);
  return files[p];
};

test("đọc NAME_FILE vào NAME và bỏ xuống dòng ở cuối", () => {
  const env = { JWT_SECRET_FILE: "/run/secrets/jwt", MONGO_URI_FILE: "/run/secrets/uri" };
  loadFileEnv(env, fakeRead({ "/run/secrets/jwt": "abc123\n", "/run/secrets/uri": "mongodb://u:p@mongo/todo\n" }));
  assert.equal(env.JWT_SECRET, "abc123");
  assert.equal(env.MONGO_URI, "mongodb://u:p@mongo/todo");
});

test("biến đặt trực tiếp thắng biến _FILE", () => {
  const env = { JWT_SECRET: "tu-env", JWT_SECRET_FILE: "/khong/doc" };
  loadFileEnv(env, fakeRead({}));
  assert.equal(env.JWT_SECRET, "tu-env");
});

test("file không tồn tại thì ném lỗi chứ không lặng lẽ để trống secret", () => {
  const env = { JWT_SECRET_FILE: "/run/secrets/thieu" };
  assert.throws(() => loadFileEnv(env, fakeRead({})), /ENOENT/);
});

test("không có _FILE thì không đụng gì", () => {
  const env = { PORT: "8000" };
  loadFileEnv(env, fakeRead({}));
  assert.deepEqual(env, { PORT: "8000" });
});
