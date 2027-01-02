export type { ConfigurationValidationIssue, ConfigurationValidationIssueCode } from "./errors.js";
export {
  createDefaultConfiguration,
  type CreateDefaultConfigurationOptions,
} from "./createDefault.js";
export {
  loadConfiguration,
  type ConfigurationLoadDiagnostic,
  type ConfigurationLoadRecovery,
  type ConfigurationLoadRecoveryCode,
  type ConfigurationLoadResult,
  type ConfigurationLoadSource,
  type ConfigurationLoadReady,
  type ConfigurationLoadWarningCode,
  type ConfigurationMigrationFailureReason,
  type ConfigurationSchemaValidator,
  type ConfigurationWriteObstacle,
  type ConfigurationWriteObstacleCode,
  type LoadConfigurationOptions,
} from "./loader.js";
export { migrateConfigurationV1toV2 } from "./migrate.js";
export { panelChangesAdminSections, validateCandidateWidgets } from "./apiValidation.js";
export {
  DEFAULT_WIDGET_STYLE,
  MAX_SETTINGS_DEPTH,
  MAX_ROTATION_INTERVAL_SECONDS,
  MIN_ROTATION_INTERVAL_SECONDS,
  parseConfiguration,
  parseConfigurationV1,
  type ParseConfigurationResult,
  type ParseConfigurationV1Result,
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
  type ConfigurationCandidateValidationResult,
  type ConfigurationCandidateValidator,
  type ConfigurationDirectoryInspection,
  type ConfigurationPublishResult,
  type ConfigurationRawReadResult,
  type ConfigurationReadResult,
  type ConfigurationStorageStage,
  type ConfigurationWriteResult,
  type StorageEntryInfo,
  type StorageFileHandle,
} from "./storage.js";
export {
  ConfigurationManager,
  type ConfigurationVersion,
  type SaveRequest,
  type ReadySnapshot,
  type ManagerLoadResult,
  type ConfigurationSnapshot,
  type SaveAuthorization,
  type SaveAuthorizeHook,
  type SaveResult,
} from "./manager.js";
