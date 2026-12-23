/**
 * Stable, machine-readable failure codes for the migration exporter.
 *
 * The CLI prints `code: message` pairs, so messages must stay free of row data
 * and credential material.
 */
export const MIGRATION_EXPORT_ERROR_CODES = [
  'unknown_argument',
  'duplicate_argument',
  'missing_argument',
  'missing_value',
  'unexpected_argument',
  'invalid_workspace_id',
  'invalid_output_path',
  'output_exists',
  'workspace_not_found',
  'invalid_export_clock',
  'manifest_contract_violation',
  'write_failed',
] as const;

export type MigrationExportErrorCode = (typeof MIGRATION_EXPORT_ERROR_CODES)[number];

export class MigrationExportError extends Error {
  readonly code: MigrationExportErrorCode;

  constructor(code: MigrationExportErrorCode, message: string) {
    super(message);
    this.name = 'MigrationExportError';
    this.code = code;
    // Restore the prototype chain so `instanceof` survives the ES2022 target
    // downlevelling performed by ts-jest.
    Object.setPrototypeOf(this, MigrationExportError.prototype);
  }
}
