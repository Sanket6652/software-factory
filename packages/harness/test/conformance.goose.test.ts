import { describe, expect, it } from "vitest";
import { fakeExecSubject, runHarnessConformance } from "../src/testkit/index.ts";

runHarnessConformance(fakeExecSubject("goose"), { describe, it, expect });
