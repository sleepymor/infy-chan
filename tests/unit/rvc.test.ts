import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { buildPrimeToneWav, buildRvcArgs, RvcService } from "../../src/services/rvc.ts";
import { Logger } from "../../src/utils/logger.ts";

test("buildRvcArgs: points Applio at the model, index, and output file", () => {
  const base = "C:\\Apps\\infy-chan";
  const args = buildRvcArgs(
    {
      applioDir: "rvc/Applio-main",
      modelPath: "rvc/models/miku/model.pth",
      indexPath: "rvc/models/miku/model.index",
      pitch: 3,
      indexRate: 0.5,
      protect: 0.33,
      f0Method: "rmvpe",
    },
    "C:\\Temp\\in.mp3",
    "C:\\Temp\\out.wav",
    base,
  );

  assert.equal(args[0], resolve(base, "rvc/Applio-main/core.py"));
  assert.equal(args[1], "infer");
  assert.equal(args[args.indexOf("--pth-path") + 1], resolve(base, "rvc/models/miku/model.pth"));
  assert.equal(args[args.indexOf("--index-path") + 1], resolve(base, "rvc/models/miku/model.index"));
  assert.equal(args[args.indexOf("--pitch") + 1], "3");
  assert.equal(args[args.indexOf("--index-rate") + 1], "0.5");
  assert.equal(args[args.indexOf("--protect") + 1], "0.33");
  assert.equal(args[args.indexOf("--f0-method") + 1], "rmvpe");
  assert.equal(args[args.indexOf("--export-format") + 1], "WAV");
  assert.equal(args[args.indexOf("--input-path") + 1], "C:\\Temp\\in.mp3");
  assert.equal(args[args.indexOf("--output-path") + 1], "C:\\Temp\\out.wav");
});

test("RvcService.prewarm: a broken Python path never throws or blocks voice", async () => {
  const logger = new Logger({ level: "error" });
  const service = new RvcService(
    {
      pythonPath: "definitely-not-python-xyz",
      applioDir: "rvc/Applio-main",
      modelPath: "rvc/models/miku/model.pth",
      indexPath: "rvc/models/miku/model.index",
      pitch: 0,
      indexRate: 0.5,
      f0Method: "rmvpe",
      protect: 0.33,
      timeoutMs: 5_000,
      startupTimeoutMs: 10_000,
      logger,
    },
    process.cwd(),
  );

  await assert.doesNotReject(() => service.prewarm());
  await assert.rejects(() => service.convert("in.mp3", "out.wav"), /RVC/);
  await service.dispose();
});

test("buildPrimeToneWav: emits a valid 16-bit mono PCM WAV", () => {
  const wav = buildPrimeToneWav(0.1, 24_000);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt16LE(20), 1, "PCM format");
  assert.equal(wav.readUInt16LE(22), 1, "mono");
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.readUInt16LE(34), 16, "bits per sample");
  assert.equal(wav.readUInt32LE(40), 2_400 * 2, "data bytes");
  assert.equal(wav.length, 44 + 2_400 * 2);
});
