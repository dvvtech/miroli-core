/**
 * Compile-time examples for the Display widget contracts (MC-003A).
 *
 * This module is never imported by the application entry point; it exists
 * only so the existing Display typecheck verifies the public shape.
 */
import type { WidgetDefinition } from "./contracts";

interface ClockSettings {
  showSeconds: boolean;
  nested: {
    label: string;
  };
}

/** A typed widget with a controller. */
export const clockWidgetExample: WidgetDefinition<ClockSettings> = {
  mount(context) {
    context.container.textContent = context.settings.nested.label;
    context.logger.info("mounted");
    context.timers.setTimeout(() => undefined, 1000);
    context.health.setWarning("data-stale");
    context.health.setError("service-unavailable");
    context.health.setOk();

    // @ts-expect-error only the Runtime supplies a new settings snapshot
    context.settings = { showSeconds: true, nested: { label: "changed" } };
    // @ts-expect-error the instance identity is stable
    context.instanceId = "another";

    // @ts-expect-error settings are deeply readonly
    context.settings.showSeconds = true;
    // @ts-expect-error nested settings are deeply readonly
    context.settings.nested.label = "changed";

    return {
      update(nextContext) {
        void nextContext.settings.showSeconds;
      },
      resize(size) {
        void size.width;
        void size.height;
      },
      destroy() {
        return undefined;
      },
    };
  },
};

/** A simple widget without a controller. */
export const simpleWidgetExample: WidgetDefinition = {
  mount(context) {
    context.container.textContent = context.type;
  },
};
