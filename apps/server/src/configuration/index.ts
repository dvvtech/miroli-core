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
export {
  BACKUP_FILE_NAME,
  ConfigurationStorage,
  defaultConfigurationFileSystem,
  PRIMARY_FILE_NAME,
  resolveDataDir,
  syncAndClosePreservingError,
  type ConfigurationFileRole,
  type ConfigurationFileSystem,
  type ConfigurationReadResult,
  type ConfigurationStorageStage,
  type ConfigurationWriteResult,
  type StorageEntryInfo,
  type StorageFileHandle,
} from "./storage.js";
