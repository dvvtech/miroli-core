import {
  SOCKET_EVENTS,
  parseDisplayState,
  type ClientToServerEvents,
  type DisplayReadyState,
  type DisplayRecoveryState,
  type DisplayState,
  type DisplayStateIssue,
  type ServerToClientEvents,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";

const STREAM_ID = "a9a0ff3b-e90b-4183-b9a0-3fc62719c803";
const PAGE_ID = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const WIDGET_ID = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const SECOND_WIDGET_ID = "c07ad522-7a8a-4043-829d-e40c4e6d2235";

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec {
  return value as Rec;
}

function widget(overrides: Rec = {}): Rec {
  return {
    id: WIDGET_ID,
    type: "miroli.clock",
    settingsVersion: 1,
    visible: true,
    layouts: {
      landscape: { x: 760, y: 465, width: 400, height: 150, zIndex: 0 },
      portrait: { x: 340, y: 885, width: 400, height: 150, zIndex: 0 },
    },
    style: {
      opacity: 1,
      backgroundColor: "transparent",
      borderRadius: 0,
      borderWidth: 0,
      borderColor: "#FFFFFF",
      padding: 0,
      rotation: 0,
    },
    settings: { showSeconds: true, showCity: true, cityName: "Москва" },
    ...overrides,
  };
}

function ready(overrides: Rec = {}): Rec {
  return {
    status: "ready",
    streamId: STREAM_ID,
    sequence: 15,
    revision: 8,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: {
      id: PAGE_ID,
      background: { color: "#000000" },
      widgets: [widget()],
    },
    ...overrides,
  };
}

function recovery(overrides: Rec = {}): Rec {
  return { status: "recovery", streamId: STREAM_ID, sequence: 16, ...overrides };
}

function pageOf(input: Rec): Rec {
  return rec(input.page);
}

function widgetsOf(input: Rec): Rec[] {
  return pageOf(input).widgets as Rec[];
}

function firstWidgetOf(input: Rec): Rec {
  const first = widgetsOf(input)[0];
  if (!first) throw new Error("fixture widget missing");
  return first;
}

function issuesOf(input: unknown): DisplayStateIssue[] {
  const result = parseDisplayState(input);
  if (result.success) throw new Error("expected validation failure");
  expect(result.issues.length).toBeGreaterThan(0);
  return result.issues;
}

function expectIssue(issues: DisplayStateIssue[], code: string, path: string): void {
  expect(issues.some((entry) => entry.code === code && entry.path === path)).toBe(true);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

describe("D3 examples", () => {
  it("accepts the working ready example from D3 unchanged", () => {
    const input = ready();
    const result = parseDisplayState(input);
    expect(result).toEqual({ success: true, value: input });
  });

  it("accepts the minimal recovery example from D3", () => {
    expect(parseDisplayState(recovery())).toEqual({
      success: true,
      value: { status: "recovery", streamId: STREAM_ID, sequence: 16 },
    });
  });

  it("accepts an empty page, one layout, and repeated types in order", () => {
    const empty = ready();
    pageOf(empty).widgets = [];
    expect(parseDisplayState(empty).success).toBe(true);

    const multi = ready();
    const second = widget({ id: SECOND_WIDGET_ID });
    rec(second.layouts).portrait = undefined;
    delete rec(second.layouts).portrait;
    widgetsOf(multi).push(second, widget({ id: "c07ad522-7a8a-4043-829d-e40c4e6d2236" }));
    const result = parseDisplayState(multi);
    expect(result.success).toBe(true);
    if (result.success && result.value.status === "ready") {
      expect(result.value.page.widgets.map((entry) => entry.id)).toEqual([
        WIDGET_ID,
        SECOND_WIDGET_ID,
        "c07ad522-7a8a-4043-829d-e40c4e6d2236",
      ]);
      expect(result.value.page.widgets[1]?.layouts).toEqual({
        landscape: { x: 760, y: 465, width: 400, height: 150, zIndex: 0 },
      });
    }
  });

  it("normalizes uppercase UUIDs to lowercase and -0 to 0", () => {
    const input = ready({ streamId: STREAM_ID.toUpperCase() });
    const target = firstWidgetOf(input);
    target.id = WIDGET_ID.toUpperCase();
    rec(target.layouts).landscape = { x: -0, y: 0, width: 400, height: 150, zIndex: -0 };
    rec(target.settings).offset = -0;
    const result = parseDisplayState(input);
    expect(result.success).toBe(true);
    if (result.success && result.value.status === "ready") {
      expect(result.value.streamId).toBe(STREAM_ID);
      const parsedWidget = result.value.page.widgets[0];
      expect(parsedWidget?.id).toBe(WIDGET_ID);
      const layout = parsedWidget?.layouts.landscape;
      expect(layout).toEqual({ x: 0, y: 0, width: 400, height: 150, zIndex: 0 });
      expect(Object.is(layout?.x, -0)).toBe(false);
      if (parsedWidget) expect(Object.is(parsedWidget.settings.offset, -0)).toBe(false);
    }
  });
});

describe("event direction and typing", () => {
  it("keeps the previous event literals and adds display:state", () => {
    expect(SOCKET_EVENTS.screenTestRequest).toBe("screen:test-request");
    expect(SOCKET_EVENTS.screenTest).toBe("screen:test");
    expect(SOCKET_EVENTS.displayState).toBe("display:state");
  });

  it("narrows by status and exposes page only on ready", () => {
    const onDisplayState: ServerToClientEvents[typeof SOCKET_EVENTS.displayState] = (payload) => {
      if (payload.status === "ready") {
        expect(payload.page.id).toBe(PAGE_ID);
      } else {
        expect(payload.status).toBe("recovery");
      }
    };
    onDisplayState(recovery() as unknown as DisplayState);
  });

  it("rejects wrong-direction and malformed uses at compile time", () => {
    const recoveryState: DisplayRecoveryState = {
      status: "recovery",
      streamId: STREAM_ID,
      sequence: 1,
    };
    // Recovery state has no page.
    // @ts-expect-error page does not exist on DisplayRecoveryState
    void recoveryState.page;

    // @ts-expect-error display:state is not a client-to-server event
    const wrongDirection: ClientToServerEvents[typeof SOCKET_EVENTS.displayState] = undefined;
    void wrongDirection;

    // @ts-expect-error revision is required on a ready state
    const missingRevision: DisplayReadyState = {
      status: "ready",
      streamId: STREAM_ID,
      sequence: 1,
      language: "ru",
      timeZone: "UTC",
      rotation: 0,
      page: { id: PAGE_ID, background: { color: "#000000" }, widgets: [] },
    };
    void missingRevision;
    expect(recoveryState.status).toBe("recovery");
  });
});

describe("envelope validation", () => {
  it.each([null, undefined, 42, "ready", [], true])("rejects a non-object root: %s", (input) => {
    expectIssue(issuesOf(input), "invalid_type", "$");
  });

  it("rejects an unknown or non-string status and a missing status", () => {
    expectIssue(issuesOf(ready({ status: "loading" })), "invalid_value", "status");
    expectIssue(issuesOf(ready({ status: 1 })), "invalid_type", "status");
    const missing = ready();
    delete missing.status;
    expectIssue(issuesOf(missing), "missing_field", "status");
  });

  it("rejects extra and missing fields, including mixed branches", () => {
    expectIssue(issuesOf(ready({ editor: {} })), "unknown_field", "$");
    expectIssue(issuesOf(recovery({ page: {} })), "unknown_field", "$");
    expectIssue(issuesOf(recovery({ revision: 8 })), "unknown_field", "$");
    const missing = ready();
    delete missing.revision;
    expectIssue(issuesOf(missing), "missing_field", "revision");
    const missingPage = ready();
    delete missingPage.page;
    expectIssue(issuesOf(missingPage), "missing_field", "page");
  });

  it("rejects malformed UUIDs at every level", () => {
    expectIssue(issuesOf(ready({ streamId: "not-a-uuid" })), "invalid_value", "streamId");
    expectIssue(issuesOf(ready({ streamId: 42 })), "invalid_type", "streamId");
    const badPage = ready();
    pageOf(badPage).id = WAVE;
    expectIssue(issuesOf(badPage), "invalid_value", "page.id");
    const badWidget = ready();
    firstWidgetOf(badWidget).id = "c07ad522-7a8a-4043-829d-e40c4e6d22";
    expectIssue(issuesOf(badWidget), "invalid_value", "page.widgets[0].id");
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN])(
    "rejects sequence %s",
    (sequence) => {
      expectIssue(issuesOf(ready({ sequence })), "invalid_value", "sequence");
    },
  );

  it("rejects string numbers and accepts safe-integer boundaries", () => {
    expectIssue(issuesOf(ready({ sequence: "15" })), "invalid_type", "sequence");
    expectIssue(issuesOf(ready({ revision: 0 })), "invalid_value", "revision");
    expectIssue(issuesOf(recovery({ sequence: "16" })), "invalid_type", "sequence");
    expect(parseDisplayState(ready({ sequence: 1, revision: 1 })).success).toBe(true);
    expect(
      parseDisplayState(
        ready({ sequence: Number.MAX_SAFE_INTEGER, revision: Number.MAX_SAFE_INTEGER }),
      ).success,
    ).toBe(true);
  });
});

const WAVE = "83bf1634-35fe-4fd7-9523-65b0617d018";

describe("page validation", () => {
  it.each([0, 90, 180, 270])("accepts rotation %s", (rotation) => {
    expect(parseDisplayState(ready({ rotation })).success).toBe(true);
  });

  it.each([45, -90, 360])("rejects rotation %s", (rotation) => {
    expectIssue(issuesOf(ready({ rotation })), "invalid_value", "rotation");
  });

  it("rejects a string rotation", () => {
    expectIssue(issuesOf(ready({ rotation: "90" })), "invalid_type", "rotation");
  });

  it.each(["Europe/Moscow", "Europe/London", "Asia/Tokyo", "UTC", "ru"])(
    "accepts language or zone value %s in its own field",
    (value) => {
      // "ru" is a language, the rest are zones; each is valid in its field.
      if (value === "ru") {
        expect(parseDisplayState(ready({ language: value })).success).toBe(true);
      } else {
        expect(parseDisplayState(ready({ timeZone: value })).success).toBe(true);
      }
    },
  );

  it.each(["+03:00", "+03", "-0500", "+0300", "-05:00", "−05:00", "−05", "−0500"])(
    "rejects numeric UTC offset zone %s",
    (timeZone) => {
      expectIssue(issuesOf(ready({ timeZone })), "invalid_value", "timeZone");
    },
  );

  it.each(["", " Europe/Moscow", "Europe/Moscow ", "Not/AZone"])("rejects zone %s", (timeZone) => {
    expectIssue(issuesOf(ready({ timeZone })), "invalid_value", "timeZone");
  });

  it.each(["", " ru", "ru ", "не язык", "@@"])("rejects language %s", (language) => {
    expectIssue(issuesOf(ready({ language })), "invalid_value", "language");
  });

  it.each(["#000000", "#000000FF", "#aAbBcC", "transparent"])("accepts color %s", (color) => {
    const input = ready();
    pageOf(input).background = { color };
    expect(parseDisplayState(input).success).toBe(true);
  });

  it.each(["#000", "#GGGGGG", "red", "", "#00000", 0])("rejects background color %s", (color) => {
    const input = ready();
    pageOf(input).background = { color };
    const issues = issuesOf(input);
    expect(
      issues.some(
        (entry) =>
          entry.path === "page.background.color" &&
          entry.code === (typeof color === "string" ? "invalid_value" : "invalid_type"),
      ),
    ).toBe(true);
  });

  it("rejects extra fields at page and background level", () => {
    const withName = ready();
    pageOf(withName).name = "Основная";
    expectIssue(issuesOf(withName), "unknown_field", "page");
    const withEditorThing = ready();
    pageOf(withEditorThing).background = { color: "#000000", image: "x" };
    expectIssue(issuesOf(withEditorThing), "unknown_field", "page.background");
  });

  it("rejects duplicate widget UUIDs differing only in case", () => {
    const input = ready();
    widgetsOf(input).push(widget({ id: WIDGET_ID.toUpperCase() }));
    expectIssue(issuesOf(input), "duplicate_id", "page.widgets[1].id");
  });

  it("rejects a non-array or sparse widgets array", () => {
    const notArray = ready();
    pageOf(notArray).widgets = {};
    expectIssue(issuesOf(notArray), "invalid_type", "page.widgets");
    const sparse = ready();
    const list: unknown[] = [];
    list[1] = widget();
    pageOf(sparse).widgets = list;
    expectIssue(issuesOf(sparse), "invalid_value", "page.widgets[0]");
  });
});

describe("widget validation", () => {
  it("rejects empty layouts and unknown orientations", () => {
    const empty = ready();
    firstWidgetOf(empty).layouts = {};
    expectIssue(issuesOf(empty), "invalid_value", "page.widgets[0].layouts");
    const unknown = ready();
    firstWidgetOf(unknown).layouts = {
      diagonal: { x: 0, y: 0, width: 10, height: 10, zIndex: 0 },
    };
    expectIssue(issuesOf(unknown), "unknown_field", "page.widgets[0].layouts");
  });

  it("rejects locked and other extra layout fields", () => {
    const input = ready();
    rec(firstWidgetOf(input).layouts).landscape = {
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      zIndex: 0,
      locked: false,
    };
    expectIssue(issuesOf(input), "unknown_field", "page.widgets[0].layouts.landscape");
  });

  it.each([
    ["x", -1],
    ["y", -0.5],
    ["width", 0],
    ["height", -3],
  ])("rejects %s=%s in a layout", (key, value) => {
    const input = ready();
    const layout = rec(firstWidgetOf(input).layouts).landscape as Rec;
    layout[key] = value;
    expectIssue(issuesOf(input), "invalid_value", `page.widgets[0].layouts.landscape.${key}`);
  });

  it("accepts fractional geometry and rejects bad zIndex values", () => {
    const input = ready();
    rec(firstWidgetOf(input).layouts).landscape = {
      x: 0.5,
      y: 1.25,
      width: 400.75,
      height: 150.5,
      zIndex: 3,
    };
    expect(parseDisplayState(input).success).toBe(true);
    for (const zIndex of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const bad = ready();
      rec(firstWidgetOf(bad).layouts).landscape = { x: 0, y: 0, width: 10, height: 10, zIndex };
      expectIssue(issuesOf(bad), "invalid_value", "page.widgets[0].layouts.landscape.zIndex");
    }
  });

  it("enforces style rules without substituting defaults", () => {
    const missing = ready();
    delete rec(firstWidgetOf(missing).style).opacity;
    expectIssue(issuesOf(missing), "missing_field", "page.widgets[0].style.opacity");

    const cases: Array<[string, unknown]> = [
      ["opacity", -0.1],
      ["opacity", 1.1],
      ["borderRadius", -1],
      ["borderWidth", -1],
      ["padding", -1],
      ["backgroundColor", "red"],
      ["borderColor", "#12"],
    ];
    for (const [key, value] of cases) {
      const input = ready();
      rec(firstWidgetOf(input).style)[key] = value;
      expectIssue(issuesOf(input), "invalid_value", `page.widgets[0].style.${key}`);
    }

    const ok = ready();
    const style = rec(firstWidgetOf(ok).style);
    style.opacity = 0;
    style.rotation = -45.5;
    style.borderRadius = 0;
    expect(parseDisplayState(ok).success).toBe(true);
    const full = ready();
    rec(firstWidgetOf(full).style).opacity = 1;
    expect(parseDisplayState(full).success).toBe(true);
  });

  it("validates type, visible and settingsVersion strictly", () => {
    for (const type of ["", "   ", 7]) {
      const input = ready();
      firstWidgetOf(input).type = type;
      const issues = issuesOf(input);
      expect(
        issues.some(
          (entry) =>
            entry.path === "page.widgets[0].type" &&
            entry.code === (typeof type === "string" ? "invalid_value" : "invalid_type"),
        ),
      ).toBe(true);
    }
    for (const visible of ["true", 1, null]) {
      const input = ready();
      firstWidgetOf(input).visible = visible;
      expectIssue(issuesOf(input), "invalid_type", "page.widgets[0].visible");
    }
    for (const settingsVersion of [0, -2, 2.5, "1"]) {
      const input = ready();
      firstWidgetOf(input).settingsVersion = settingsVersion;
      const issues = issuesOf(input);
      expect(
        issues.some(
          (entry) =>
            entry.path === "page.widgets[0].settingsVersion" &&
            entry.code === (typeof settingsVersion === "string" ? "invalid_type" : "invalid_value"),
        ),
      ).toBe(true);
    }
    const future = ready();
    firstWidgetOf(future).settingsVersion = 999;
    expect(parseDisplayState(future).success).toBe(true);
  });

  it("rejects extra widget fields such as name", () => {
    const input = ready();
    firstWidgetOf(input).name = "Часы";
    expectIssue(issuesOf(input), "unknown_field", "page.widgets[0]");
  });

  it("isolates unknown types, future versions and wrong-typed settings values", () => {
    const input = ready();
    const target = firstWidgetOf(input);
    target.type = "future.widget";
    target.settingsVersion = 42;
    target.settings = { showSeconds: "yes", nested: [1, null, true, { deep: "ok" }] };
    const result = parseDisplayState(input);
    expect(result.success).toBe(true);
    if (result.success && result.value.status === "ready") {
      expect(result.value.page.widgets[0]?.settings).toEqual({
        showSeconds: "yes",
        nested: [1, null, true, { deep: "ok" }],
      });
    }
    // A structurally damaged widget is rejected wholesale...
    const damaged = ready();
    widgetsOf(damaged).push({ id: WIDGET_ID_DEAD });
    expect(parseDisplayState(damaged).success).toBe(false);
    // ...and the parser still works after a failure.
    expect(parseDisplayState(ready()).success).toBe(true);
  });
});

const WIDGET_ID_DEAD = "dead-beef";

describe("single-read snapshots and sparse arrays", () => {
  it.each(["visible", "settings", "status", "widgets"])(
    "uses the same %s value for validation and output",
    (field) => {
      const input = ready();
      const owner =
        field === "status" ? input : field === "widgets" ? pageOf(input) : firstWidgetOf(input);
      const original = owner[field];
      let reads = 0;
      Object.defineProperty(owner, field, {
        enumerable: true,
        get: () => (++reads === 1 ? original : {}),
      });
      expect(parseDisplayState(input)).toEqual({ success: true, value: ready() });
      expect(reads).toBe(1);
    },
  );

  it.each(["widgets", "settings"])("stops at the first hole in %s", (field) => {
    const input = ready();
    const sparse = new Array<unknown>(1024);
    let readPastHole = false;
    Object.defineProperty(sparse, 1, {
      get() {
        readPastHole = true;
        return null;
      },
    });
    if (field === "widgets") pageOf(input).widgets = sparse;
    else firstWidgetOf(input).settings = { list: sparse };

    const issues = issuesOf(input);
    const path = field === "widgets" ? "page.widgets[0]" : "page.widgets[0].settings";
    expectIssue(issues, "invalid_value", path);
    expect(readPastHole).toBe(false);
  });
});

describe("settings protection", () => {
  it("requires settings to be a JSON object", () => {
    for (const settings of [[], "x", 1, null]) {
      const input = ready();
      firstWidgetOf(input).settings = settings;
      expectIssue(issuesOf(input), "invalid_type", "page.widgets[0].settings");
    }
  });

  it("accepts a frozen input and returns an independent snapshot", () => {
    const input = deepFreeze(ready());
    const result = parseDisplayState(input);
    expect(result.success).toBe(true);
    if (result.success && result.value.status === "ready") {
      const parsedWidget = result.value.page.widgets[0];
      expect(parsedWidget).toBeDefined();
      if (parsedWidget) {
        rec(parsedWidget.settings).cityName = "Changed";
        rec(parsedWidget.layouts).landscape = { x: 1, y: 1, width: 1, height: 1, zIndex: 9 };
        expect(rec(firstWidgetOf(input as Rec).settings).cityName).toBe("Москва");
        expect(result).not.toBe(input);
      }
    }
    // Mutating the input afterwards must not leak into the snapshot.
    const mutable = ready();
    const snapshot = parseDisplayState(mutable);
    rec(firstWidgetOf(mutable).settings).cityName = "Токио";
    if (snapshot.success && snapshot.value.status === "ready") {
      expect(snapshot.value.page.widgets[0]?.settings.cityName).toBe("Москва");
    }
  });

  it("preserves an own __proto__ key as data through a JSON round-trip", () => {
    const input = ready();
    firstWidgetOf(input).settings = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Rec;
    const result = parseDisplayState(input);
    expect(result.success).toBe(true);
    if (result.success && result.value.status === "ready") {
      const settings = result.value.page.widgets[0]?.settings;
      expect(settings).toBeDefined();
      if (settings) {
        expect(Object.hasOwn(settings, "__proto__")).toBe(true);
        expect(JSON.parse(JSON.stringify(settings))).toEqual(
          JSON.parse('{"__proto__":{"polluted":true},"a":1}'),
        );
      }
    }
    expect(rec({}).polluted).toBeUndefined();
  });

  function nested(levels: number): Rec {
    let value: Rec = {};
    for (let i = 1; i < levels; i++) value = { next: value };
    return value;
  }

  it.each([1, 2, 128])("accepts settings nested %s deep", (levels) => {
    const input = ready();
    firstWidgetOf(input).settings = nested(levels);
    expect(parseDisplayState(input).success).toBe(true);
  });

  it.each([129, 5000])("rejects settings nested %s deep", (levels) => {
    const input = ready();
    firstWidgetOf(input).settings = nested(levels);
    expectIssue(issuesOf(input), "invalid_value", "page.widgets[0].settings");
  });

  it("rejects cycles, holes and non-JSON settings values", () => {
    const cyclic = ready();
    const cyclicSettings: Rec = {};
    cyclicSettings.self = cyclicSettings;
    firstWidgetOf(cyclic).settings = cyclicSettings;
    expectIssue(issuesOf(cyclic), "invalid_value", "page.widgets[0].settings");

    const sparse = ready();
    const holey: unknown[] = [];
    holey[2] = 1;
    firstWidgetOf(sparse).settings = { list: holey };
    expectIssue(issuesOf(sparse), "invalid_value", "page.widgets[0].settings");

    const badValues: unknown[] = [
      new Date(0),
      new Map(),
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      () => 1,
      10n,
      Symbol("x"),
    ];
    for (const bad of badValues) {
      const input = ready();
      firstWidgetOf(input).settings = { value: bad };
      expect(parseDisplayState(input).success).toBe(false);
    }
  });

  it("never leaks secrets, key names or exception text into issues", () => {
    const marker = "SECRET-MARKER-12345";
    const input = ready({ sequence: 0 });
    firstWidgetOf(input).settings = { token: marker };
    expect(JSON.stringify(issuesOf(input))).not.toContain(marker);

    const named = ready();
    named[marker] = true;
    const namedIssues = issuesOf(named);
    expect(JSON.stringify(namedIssues)).not.toContain(marker);
    expectIssue(namedIssues, "unknown_field", "$");

    const throwing = ready();
    Object.defineProperty(throwing, "page", {
      enumerable: true,
      get(): never {
        throw new Error(marker);
      },
    });
    const thrown = parseDisplayState(throwing);
    expect(thrown.success).toBe(false);
    expect(JSON.stringify(thrown)).not.toContain(marker);
  });

  it("rejects inherited protocol values", () => {
    const input: Rec = Object.create(pageProto());
    Object.assign(input, ready());
    expect(parseDisplayState(input).success).toBe(false);
  });
});

function pageProto(): Rec {
  return ready();
}
