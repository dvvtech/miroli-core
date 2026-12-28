export type { ConfigurationValidationIssue, ConfigurationValidationIssueCode } from "./errors.js";
export {
  createDefaultConfiguration,
  type CreateDefaultConfigurationOptions,
} from "./createDefault.js";
export {
  DEFAULT_WIDGET_STYLE,
  MAX_SETTINGS_DEPTH,
  parseConfiguration,
  type ParseConfigurationResult,
} from "./parse.js";
