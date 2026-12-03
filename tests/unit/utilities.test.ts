import { test } from "node:test";
import assert from "node:assert/strict";
import { computeGpa, convert, parseConversion } from "../../src/features/utilities.ts";

test("computeGpa: correctly calculates weighted GPA on 4.0 scale", () => {
  const res = computeGpa([
    { grade: "A", credits: 3 },
    { grade: "B+", credits: 4 },
    { grade: "B", credits: 3 },
  ]);
  // A=4.0*3=12, B+=3.3*4=13.2, B=3.0*3=9. Total=34.2, Credits=10 -> GPA=3.42
  assert.equal(res.gpa, 3.42);
  assert.equal(res.totalCredits, 10);
  assert.equal(res.invalid.length, 0);
});

test("computeGpa: ignores invalid grades gracefully", () => {
  const res = computeGpa([
    { grade: "A", credits: 3 },
    { grade: "INVALID", credits: 2 },
  ]);
  assert.equal(res.gpa, 4.0);
  assert.equal(res.totalCredits, 3);
  assert.equal(res.invalid.length, 1);
});

test("convert: parses and executes linear unit conversion", () => {
  const parsed = parseConversion("1024 mb to gb");
  assert.ok(parsed);
  assert.equal(parsed.value, 1024);
  assert.equal(parsed.from, "mb");
  assert.equal(parsed.to, "gb");

  const res = convert(parsed.value, parsed.from, parsed.to);
  assert.equal(res.result, 1);
  assert.equal(res.label, "data");
});

test("convert: converts temperature accurately", () => {
  const res = convert(100, "c", "f");
  assert.equal(res.result, 212);
  assert.equal(res.label, "temperature");
});
