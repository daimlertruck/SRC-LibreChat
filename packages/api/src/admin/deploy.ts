import { z } from 'zod';
import yaml from 'js-yaml';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { PrincipalType, permissionsSchema } from 'librechat-data-provider';
import { tenantStorage, getExpectedRevision } from '@librechat/data-schemas';
import type { ConfigRecord } from '@librechat/data-schemas';
import type { AdminRolesService, AdminRolesServiceDeps, RoleServiceError } from './roles';
import type { AdminConfigService, AdminConfigDeps, ConfigWriteError } from './config';
import type { AdminCaller } from './audit';
import {
  isConfigSecretAncestorPath,
  isConfigSecretRelatedSegments,
  decryptConfigSecret,
} from './secrets';
import { createAdminConfigService, TRUSTED_CONFIG_GRANTS } from './config';
import { createAdminRolesService } from './roles';
import { diffRolePermissions } from './audit';

const flagsSchema = z.record(z.string(), z.boolean());

const roleSchema = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string().optional(),
  permissions: z.record(z.string(), flagsSchema).optional(),
  config: z
    .strictObject({
      priority: z.number().nonnegative().optional(),
      overrides: z.record(z.string(), z.unknown()),
    })
    .optional(),
});

const specSchema = z
  .strictObject({ roles: z.array(roleSchema).min(1) })
  .superRefine((spec, ctx) => {
    const seen = new Set<string>();
    spec.roles.forEach((role, index) => {
      if (seen.has(role.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', index, 'name'],
          message: `role ${role.name} is listed more than once`,
        });
      }
      seen.add(role.name);
      for (const [type, flags] of Object.entries(role.permissions ?? {})) {
        const known = permissionsSchema.shape[type as keyof typeof permissionsSchema.shape];
        if (!known) {
          ctx.addIssue({
            code: 'custom',
            path: ['roles', index, 'permissions', type],
            message: `unknown permission type ${type}`,
          });
          continue;
        }
        for (const flag of Object.keys(flags)) {
          if (!(flag in known.shape)) {
            ctx.addIssue({
              code: 'custom',
              path: ['roles', index, 'permissions', type, flag],
              message: `unknown ${type} permission ${flag}`,
            });
          }
        }
      }
    });
  });

type DeploySpec = z.infer<typeof specSchema>;
type RoleSpec = DeploySpec['roles'][number];
type PermissionMap = NonNullable<Parameters<typeof diffRolePermissions>[0]>;

export type DeployStep =
  | { kind: 'create'; changes: string[] }
  | { kind: 'description' }
  | { kind: 'permissions'; changes: string[] }
  | { kind: 'config'; action: 'create' | 'replace' };

export interface RolePlan {
  name: string;
  steps: DeployStep[];
}

export type DeployFailure =
  | { code: 'DEPLOY_SPEC_INVALID'; issues: string[] }
  | {
      code: 'DEPLOY_STEP_FAILED';
      role: string;
      step: DeployStep['kind'];
      cause: RoleServiceError | ConfigWriteError;
    };

export type DeployResult =
  | { ok: true; plan: RolePlan[]; applied: number }
  | { ok: false; error: DeployFailure; plan: RolePlan[]; applied: number };

export interface DeployDeps {
  roles: AdminRolesService;
  config: AdminConfigService;
  getRoleByName: AdminRolesServiceDeps['getRoleByName'];
  findConfigByPrincipal: AdminConfigDeps['findConfigByPrincipal'];
}

export interface DeployOptions {
  dryRun: boolean;
  caller: AdminCaller;
}

interface Target {
  spec: RoleSpec;
  stored: ConfigRecord | null;
  plan: RolePlan;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isSecretLocation(segments: string[]): boolean {
  return isConfigSecretRelatedSegments(segments) && !isConfigSecretAncestorPath(segments.join('.'));
}

function sameOverrides(wanted: unknown, stored: unknown, segments: string[]): boolean {
  if (typeof wanted === 'string' && isSecretLocation(segments)) {
    return stored === wanted || decryptConfigSecret(stored) === wanted;
  }
  if (Array.isArray(wanted)) {
    return (
      Array.isArray(stored) &&
      stored.length === wanted.length &&
      wanted.every((item, index) => sameOverrides(item, stored[index], [...segments, `${index}`]))
    );
  }
  if (!isRecord(wanted)) {
    return wanted === stored;
  }
  if (!isRecord(stored)) {
    return false;
  }
  const extra = Object.keys(stored).filter(
    (key) => !(key in wanted) && !isSecretLocation([...segments, key]),
  );
  return (
    extra.length === 0 &&
    Object.entries(wanted).every(([key, value]) =>
      sameOverrides(value, stored[key], [...segments, key]),
    )
  );
}

function sameConfig(config: NonNullable<RoleSpec['config']>, stored: ConfigRecord | null): boolean {
  if (!stored || !stored.isActive) {
    return false;
  }
  if (config.priority != null && config.priority !== stored.priority) {
    return false;
  }
  return sameOverrides(config.overrides, stored.overrides, []);
}

function permissionChanges(
  current: PermissionMap,
  wanted: Record<string, Record<string, boolean>>,
): string[] {
  const next: PermissionMap = { ...current };
  for (const [type, flags] of Object.entries(wanted)) {
    next[type] = { ...current[type], ...flags };
  }
  return diffRolePermissions(current, next);
}

async function planRole(spec: RoleSpec, deps: DeployDeps): Promise<Target> {
  const [existing, stored] = await Promise.all([
    deps.getRoleByName(spec.name),
    spec.config
      ? deps.findConfigByPrincipal(PrincipalType.ROLE, spec.name, { includeInactive: true })
      : null,
  ]);
  const steps: DeployStep[] = [];
  if (!existing) {
    steps.push({ kind: 'create', changes: permissionChanges({}, spec.permissions ?? {}) });
  } else {
    if (spec.description != null && spec.description !== existing.description) {
      steps.push({ kind: 'description' });
    }
    const changes = permissionChanges(existing.permissions ?? {}, spec.permissions ?? {});
    if (changes.length > 0) {
      steps.push({ kind: 'permissions', changes });
    }
  }
  if (spec.config && !sameConfig(spec.config, stored)) {
    steps.push({ kind: 'config', action: stored ? 'replace' : 'create' });
  }
  return { spec, stored, plan: { name: spec.name, steps } };
}

async function applyStep(
  { spec, stored }: Target,
  step: DeployStep,
  deps: DeployDeps,
  caller: AdminCaller,
): Promise<RoleServiceError | ConfigWriteError | null> {
  if (step.kind === 'config') {
    const result = await deps.config.replaceOverrides(
      {
        principalType: PrincipalType.ROLE,
        principalId: spec.name,
        overrides: spec.config?.overrides,
        priority: spec.config?.priority,
        expectedRevision: getExpectedRevision(stored),
      },
      { source: caller, tenantId: caller.tenantId, grants: TRUSTED_CONFIG_GRANTS },
    );
    return result.ok ? null : result.error;
  }
  if (step.kind === 'create') {
    const result = await deps.roles.createRole(spec, caller);
    return result.ok ? null : result.error;
  }
  if (step.kind === 'description') {
    const result = await deps.roles.updateDescription(spec.name, spec.description, caller);
    return result.ok ? null : result.error;
  }
  const result = await deps.roles.setPermissions(spec.name, spec.permissions, caller);
  return result.ok ? null : result.error;
}

async function deploy(
  input: unknown,
  deps: DeployDeps,
  options: DeployOptions,
): Promise<DeployResult> {
  const parsed = specSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    return { ok: false, error: { code: 'DEPLOY_SPEC_INVALID', issues }, plan: [], applied: 0 };
  }
  const { roles } = parsed.data;
  const issues: string[] = [];
  const targets = await Promise.all(roles.map((spec) => planRole(spec, deps)));
  targets.forEach(({ spec, plan }, index) => {
    const create = plan.steps.some((step) => step.kind === 'create');
    const invalid = deps.roles.validate(spec, create);
    if (invalid) {
      issues.push(`roles.${index}: ${invalid.message}`);
    }
  });
  const plan = targets.map((target) => target.plan);
  if (issues.length > 0) {
    return { ok: false, error: { code: 'DEPLOY_SPEC_INVALID', issues }, plan, applied: 0 };
  }
  if (options.dryRun) {
    return { ok: true, plan, applied: 0 };
  }
  let applied = 0;
  for (const target of targets) {
    for (const step of target.plan.steps) {
      const cause = await applyStep(target, step, deps, options.caller);
      if (cause) {
        const error: DeployFailure = {
          code: 'DEPLOY_STEP_FAILED',
          role: target.spec.name,
          step: step.kind,
          cause,
        };
        return { ok: false, error, plan, applied };
      }
      applied++;
    }
  }
  return { ok: true, plan, applied };
}

export function deployRoles(
  input: unknown,
  deps: DeployDeps,
  options: DeployOptions,
): Promise<DeployResult> {
  const { tenantId } = options.caller;
  const run = () => deploy(input, deps, options);
  return tenantId ? tenantStorage.run({ tenantId }, run) : run();
}

export function getDeployExitCode(result: DeployResult): number {
  if (result.ok) {
    return 0;
  }
  return result.applied > 0 ? 2 : 1;
}

function describeStep(step: DeployStep): string {
  switch (step.kind) {
    case 'create':
      return step.changes.length > 0 ? `create (${step.changes.join(', ')})` : 'create';
    case 'description':
      return 'description';
    case 'permissions':
      return `permissions ${step.changes.join(', ')}`;
    default:
      return `config ${step.action}`;
  }
}

function describeCause(cause: RoleServiceError | ConfigWriteError): string {
  if ('message' in cause) {
    return `${cause.code}: ${cause.message}`;
  }
  if ('issues' in cause) {
    return `${cause.code}: ${cause.issues.map(({ path, code }) => `${path} (${code})`).join(', ')}`;
  }
  if ('reason' in cause) {
    return `${cause.code}: ${cause.reason}`;
  }
  return cause.code;
}

export function formatDeployReport(result: DeployResult, dryRun: boolean): string[] {
  const lines = result.plan.map(
    ({ name, steps }) =>
      `${name}: ${steps.length > 0 ? steps.map(describeStep).join('; ') : 'unchanged'}`,
  );
  const planned = result.plan.reduce((sum, { steps }) => sum + steps.length, 0);
  if (result.ok) {
    lines.push(
      dryRun
        ? `Dry run: nothing applied (${planned} planned).`
        : `Applied ${result.applied} of ${planned} planned changes.`,
    );
    return lines;
  }
  const { error } = result;
  if (error.code === 'DEPLOY_SPEC_INVALID') {
    lines.push('Invalid deploy file:', ...error.issues.map((issue) => `  ${issue}`));
    lines.push('Nothing was applied.');
    return lines;
  }
  lines.push(`${error.role}: ${error.step} failed with ${describeCause(error.cause)}`);
  lines.push(`Applied ${result.applied} of ${planned} planned changes; the rest were not applied.`);
  return lines;
}

const USAGE =
  'Usage: npm run deploy:roles -- <file.yaml|file.json> [--dry-run] [--tenant <id>] [--actor <label>]';

async function readSpec(
  file: string,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return { ok: false, error: `Cannot read ${file}` };
  }
  if (file.endsWith('.json')) {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false, error: `${file} is not valid JSON` };
    }
  }
  try {
    return { ok: true, value: yaml.load(text) };
  } catch (error) {
    if (error instanceof yaml.YAMLException) {
      return { ok: false, error: `${file}: ${error.reason} at line ${error.mark.line + 1}` };
    }
    return { ok: false, error: `${file} is not valid YAML` };
  }
}

export async function runRoleDeploy(
  argv: string[],
  deps: {
    roleDeps: AdminRolesServiceDeps;
    configDeps: AdminConfigDeps;
    print: (line: string) => void;
  },
): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'dry-run': { type: 'boolean', default: false },
        tenant: { type: 'string' },
        actor: { type: 'string' },
      },
    });
  } catch {
    deps.print(USAGE);
    return 1;
  }
  const [file] = args.positionals;
  if (!file || args.positionals.length > 1) {
    deps.print(USAGE);
    return 1;
  }
  const spec = await readSpec(file);
  if (!spec.ok) {
    deps.print(spec.error);
    return 1;
  }
  const { actor, tenant } = args.values;
  const dryRun = args.values['dry-run'];
  const caller: AdminCaller = {
    actor: { type: 'system', name: actor ? `deploy-roles:${actor}` : 'deploy-roles' },
    tenantId: tenant,
  };
  const result = await deployRoles(
    spec.value,
    {
      roles: createAdminRolesService(deps.roleDeps),
      config: createAdminConfigService(deps.configDeps),
      getRoleByName: deps.roleDeps.getRoleByName,
      findConfigByPrincipal: deps.configDeps.findConfigByPrincipal,
    },
    { dryRun, caller },
  );
  formatDeployReport(result, dryRun).forEach((line) => deps.print(line));
  return getDeployExitCode(result);
}
