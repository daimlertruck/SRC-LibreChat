const { isAuditFailClosed } = require('@librechat/api');
const {
  getAppConfig,
  overrideCacheTtl,
  rederiveEndpoints,
  invalidateConfigCaches,
} = require('~/server/services/Config');
const db = require('~/models');

const auditFailClosed = isAuditFailClosed(process.env, false);

const roles = db.withRoleRecovery(invalidateConfigCaches);

const roleDeps = {
  getRoleByName: db.getPartitionRole,
  createRoleByName: roles.createRoleByName,
  updateRoleByName: db.updateRoleByName,
  updateAccessPermissions: db.updateAccessPermissions,
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed,
};

const configDeps = {
  listAllConfigs: db.listAllConfigs,
  findConfigByPrincipal: db.findConfigByPrincipal,
  writeConfigDocument: db.writeConfigDocument,
  unsetConfigFieldTracked: db.unsetConfigFieldTracked,
  deleteConfig: db.deleteConfig,
  toggleConfigActiveTracked: db.toggleConfigActiveTracked,
  setConfigPriority: db.setConfigPriority,
  principalExists: db.principalExists,
  getAppConfig,
  invalidateConfigCaches,
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed,
  overrideCacheTtlMs: overrideCacheTtl,
  overrideEnvAllowlist: process.env.CONFIG_OVERRIDE_ENV_ALLOWLIST,
  rederiveEndpoints,
};

module.exports = { roles, roleDeps, configDeps };
