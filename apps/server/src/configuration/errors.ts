export type ConfigurationValidationIssueCode =
  | "missing_field"
  | "unknown_field"
  | "invalid_type"
  | "invalid_value"
  | "unsupported_schema_version"
  | "duplicate_id"
  | "unknown_reference";

/**
 * One validation problem. `path` uses dotted/indexed notation rooted at the
 * document (e.g. `pages[0].widgets[1].layouts.portrait.width`); the root
 * itself is `$`. Issues never embed the input document or setting values.
 */
export interface ConfigurationValidationIssue {
  code: ConfigurationValidationIssueCode;
  path: string;
  message: string;
}
