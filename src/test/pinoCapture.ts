import { Writable } from "node:stream";
import pino from "pino";

// pino の出力文字列をメモリ上へ集めるテスト用ロガーを作る。
export function createPinoCaptureLogger(level: pino.Level = "warn") {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return {
    log: pino({ level }, stream),
    output: () => chunks.join(""),
  };
}
