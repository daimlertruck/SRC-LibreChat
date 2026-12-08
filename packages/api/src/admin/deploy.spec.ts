import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalModel, PrincipalType, SystemRoles } from 'librechat-data-provider';
import type { RecordAuditEntryInput } from '@librechat/data-schemas';

process.env.CREDS_KEY =
  process.env.CREDS_KEY ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.CREDS_IV = process.env.CREDS_IV ?? '0123456789abcdef0123456789abcdef';

type DataSchemas = typeof import('@librechat/data-schemas');
type Deploy = typeof import('./deploy');
type Methods = ReturnType<DataSchemas['createMethods']>;

const LIFECYCLE_TIMEOUT_MS = 180_000;
const ROBOT = { type: 'system' as const, name: 'deploy-roles' };

let mongoServer: MongoMemoryServer;
let methods: Methods;
let data: DataSchemas;
let deploy: Deploy;
let createAdminRolesService: typeof import('./roles').createAdminRolesService;
let createAdminConfigService: typeof import('./config').createAdminConfigService;
let decryptConfigSecret: typeof import('./secrets').decryptConfigSecret;
let folder: string;

beforeAll(async () => {
  const [dataSchemas, deployModule, rolesModule, configModule, secretsModule, server] =
    await Promise.all([
      import('@librechat/data-schemas'),
      import('./deploy'),
      import('./roles'),
      import('./config'),
      import('./secrets'),
      MongoMemoryServer.create(),
    ]);
  data = dataSchemas;
  deploy = deployModule;
  createAdminRolesService = rolesModule.createAdminRolesService;
  createAdminConfigService = configModule.createAdminConfigService;
  decryptConfigSecret = secretsModule.decryptConfigSecret;
  mongoServer = server;
  jest.spyOn(data.logger, 'error').mockReturnValue(data.logger);
  jest.spyOn(data.logger, 'warn').mockReturnValue(data.logger);
  jest.spyOn(data.logger, 'info').mockReturnValue(data.logger);
  await mongoose.connect(mongoServer.getUri());
  data.createModels(mongoose);
  methods = data.createMethods(mongoose);
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  folder = await mkdtemp(path.join(os.tmpdir(), 'deploy-'));
}, LIFECYCLE_TIMEOUT_MS);

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
  await mongoose.disconnect();
  await mongoServer?.stop();
}, LIFECYCLE_TIMEOUT_MS);

beforeEach(async () => {
  await Promise.all(['Role', 'Config'].map((name) => mongoose.models[name].deleteMany({})));
});

function wiring(entries: RecordAuditEntryInput[], invalidated: Array<string | null> = []) {
  const recordAuditEntry = async (entry: RecordAuditEntryInput) => {
    entries.push(entry);
  };
  return {
    roleDeps: {
      getRoleByName: methods.getPartitionRole,
      createRoleByName: methods.createRoleByName,
      updateRoleByName: methods.updateRoleByName,
      updateAccessPermissions: methods.updateAccessPermissions,
      recordAuditEntry,
    },
    configDeps: {
      listAllConfigs: methods.listAllConfigs,
      findConfigByPrincipal: methods.findConfigByPrincipal,
      writeConfigDocument: methods.writeConfigDocument,
      unsetConfigFieldTracked: methods.unsetConfigFieldTracked,
      deleteConfig: methods.deleteConfig,
      toggleConfigActiveTracked: methods.toggleConfigActiveTracked,
      invalidateConfigCaches: async (tenantId?: string) => {
        invalidated.push(tenantId ?? null);
      },
      recordAuditEntry,
    },
  };
}

function deployDeps(entries: RecordAuditEntryInput[], invalidated: Array<string | null> = []) {
  const { roleDeps, configDeps } = wiring(entries, invalidated);
  return {
    roles: createAdminRolesService(roleDeps),
    config: createAdminConfigService(configDeps),
    getRoleByName: roleDeps.getRoleByName,
    findConfigByPrincipal: configDeps.findConfigByPrincipal,
  };
}

function run(
  spec: unknown,
  entries: RecordAuditEntryInput[] = [],
  options: { dryRun?: boolean; tenantId?: string; invalidated?: Array<string | null> } = {},
) {
  const caller = options.tenantId ? { actor: ROBOT, tenantId: options.tenantId } : { actor: ROBOT };
  return deploy.deployRoles(spec, deployDeps(entries, options.invalidated), {
    dryRun: options.dryRun ?? false,
    caller,
  });
}

const analyst = {
  name: 'analyst',
  description: 'Reads prompts',
  permissions: { PROMPTS: { USE: true, CREATE: false } },
  config: { priority: 7, overrides: { memory: { charLimit: 500 } } },
};

function storedConfig(name: string) {
  return methods.findConfigByPrincipal(PrincipalType.ROLE, name, { includeInactive: true });
}

describe('deployRoles', () => {
  it('reports the plan of a dry run and writes nothing', async () => {
    const entries: RecordAuditEntryInput[] = [];
    const result = await run({ roles: [analyst] }, entries, { dryRun: true });

    expect(result).toEqual({
      ok: true,
      applied: 0,
      plan: [
        {
          name: 'analyst',
          steps: [
            { kind: 'create', changes: ['PROMPTS.CREATE=false', 'PROMPTS.USE=true'] },
            { kind: 'config', action: 'create' },
          ],
        },
      ],
    });
    expect(await methods.getPartitionRole('analyst')).toBeNull();
    expect(await storedConfig('analyst')).toBeNull();
    expect(entries).toEqual([]);
  });

  it('creates the role, its permissions and its config profile, audited as the system actor', async () => {
    const entries: RecordAuditEntryInput[] = [];
    const invalidated: Array<string | null> = [];
    const result = await run({ roles: [analyst] }, entries, { invalidated });

    expect(result).toMatchObject({ ok: true, applied: 2 });
    const role = await methods.getPartitionRole('analyst');
    expect(role?.description).toBe('Reads prompts');
    expect(role?.permissions?.PROMPTS).toMatchObject({ USE: true, CREATE: false });
    const config = await storedConfig('analyst');
    expect(config).toMatchObject({
      priority: 7,
      isActive: true,
      overrides: analyst.config.overrides,
    });
    expect(invalidated).toEqual([null]);
    expect(entries.map((entry) => [entry.action, entry.actor])).toEqual([
      ['role.created', ROBOT],
      ['config.created', ROBOT],
    ]);
    expect(entries[0].metadata?.permissions).toBe('PROMPTS.CREATE=false, PROMPTS.USE=true');
  });

  it('changes nothing on a second run of the same file, a stored secret included', async () => {
    const secret = 'sk-serper-secret-value';
    const spec = {
      roles: [
        {
          ...analyst,
          config: {
            overrides: {
              memory: { charLimit: 500 },
              webSearch: { searchProvider: 'serper', serperApiKey: secret },
            },
          },
        },
      ],
    };
    await run(spec);
    const stored = await storedConfig('analyst');
    const webSearch = (stored?.overrides as { webSearch: { serperApiKey: string } }).webSearch;
    expect(webSearch.serperApiKey).not.toBe(secret);
    expect(decryptConfigSecret(webSearch.serperApiKey)).toBe(secret);

    const entries: RecordAuditEntryInput[] = [];
    const again = await run(spec, entries);

    expect(again).toEqual({ ok: true, applied: 0, plan: [{ name: 'analyst', steps: [] }] });
    expect(entries).toEqual([]);
    const current = await storedConfig('analyst');
    expect(current && data.getConfigRevision(current)).toBe(
      stored && data.getConfigRevision(stored),
    );
  });

  it('turns a deactivated profile back on', async () => {
    await run({ roles: [analyst] });
    expect((await run({ roles: [analyst] }, [], { dryRun: true })).plan).toEqual([
      { name: 'analyst', steps: [] },
    ]);
    await methods.toggleConfigActiveTracked(PrincipalType.ROLE, 'analyst', false);

    const result = await run({ roles: [analyst] });

    expect(result.plan).toEqual([
      { name: 'analyst', steps: [{ kind: 'config', action: 'replace' }] },
    ]);
    expect((await storedConfig('analyst'))?.isActive).toBe(true);
  });

  it('rewrites a profile whose secret changed', async () => {
    const overrides = (key: string) => ({
      webSearch: { searchProvider: 'serper', serperApiKey: key },
    });
    await run({ roles: [{ name: 'analyst', config: { overrides: overrides('sk-old-secret') } }] });

    const result = await run(
      { roles: [{ name: 'analyst', config: { overrides: overrides('sk-new-secret') } }] },
      [],
      { dryRun: true },
    );

    expect(result.plan).toEqual([
      { name: 'analyst', steps: [{ kind: 'config', action: 'replace' }] },
    ]);
  });

  it('updates the description and only the permission flags that differ on an existing role', async () => {
    await methods.createRoleByName({
      name: 'analyst',
      description: 'Old',
      permissions: { PROMPTS: { USE: true, CREATE: true, SHARE: true } },
    });
    const entries: RecordAuditEntryInput[] = [];

    const result = await run(
      {
        roles: [
          {
            name: 'analyst',
            description: 'New',
            permissions: { PROMPTS: { USE: true, CREATE: false } },
          },
        ],
      },
      entries,
    );

    expect(result).toEqual({
      ok: true,
      applied: 2,
      plan: [
        {
          name: 'analyst',
          steps: [
            { kind: 'description' },
            { kind: 'permissions', changes: ['PROMPTS.CREATE=false'] },
          ],
        },
      ],
    });
    const role = await methods.getPartitionRole('analyst');
    expect(role?.description).toBe('New');
    expect(role?.permissions?.PROMPTS).toMatchObject({ USE: true, CREATE: false, SHARE: true });
    expect(entries.map((entry) => entry.action)).toEqual([
      'role.updated',
      'role.permissions_updated',
    ]);
  });

  it('sets permissions on a system role, whose name a new role could not take', async () => {
    await mongoose.models.Role.create({
      name: SystemRoles.USER,
      permissions: { PROMPTS: { USE: true } },
    });

    const result = await run({
      roles: [{ name: SystemRoles.USER, permissions: { PROMPTS: { USE: false } } }],
    });

    expect(result).toMatchObject({ ok: true, applied: 1 });
    expect((await methods.getPartitionRole(SystemRoles.USER))?.permissions?.PROMPTS?.USE).toBe(
      false,
    );
  });

  it.each([
    [
      'an unknown key',
      { roles: [{ ...analyst, color: 'blue' }] },
      'roles.0: Unrecognized key: "color"',
    ],
    [
      'an unknown permission type',
      { roles: [{ name: 'analyst', permissions: { ROCKETS: { USE: true } } }] },
      'roles.0.permissions.ROCKETS: unknown permission type ROCKETS',
    ],
    [
      'an unknown permission flag',
      { roles: [{ name: 'analyst', permissions: { PROMPTS: { LAUNCH: true } } }] },
      'roles.0.permissions.PROMPTS.LAUNCH: unknown PROMPTS permission LAUNCH',
    ],
    [
      'a role listed twice',
      { roles: [{ name: 'editor' }, { name: 'editor' }] },
      'roles.1.name: role editor is listed more than once',
    ],
    [
      'a reserved name for a new role',
      { roles: [{ name: 'members' }] },
      'roles.0: name is a reserved path segment',
    ],
  ])('rejects %s before writing anything', async (_case, spec, issue) => {
    const entries: RecordAuditEntryInput[] = [];
    const result = await run(
      { roles: [analyst, ...(spec as { roles: unknown[] }).roles] },
      entries,
    );
    const shifted = issue.replace(/^roles\.(\d+)/, (_match, index) => `roles.${Number(index) + 1}`);

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ applied: 0, error: { code: 'DEPLOY_SPEC_INVALID' } });
    expect(
      !result.ok && result.error.code === 'DEPLOY_SPEC_INVALID' && result.error.issues,
    ).toContain(shifted);
    expect(deploy.getDeployExitCode(result)).toBe(1);
    expect(await methods.getPartitionRole('analyst')).toBeNull();
    expect(entries).toEqual([]);
  });

  it('stops at a rejected step and reports what was already applied', async () => {
    const entries: RecordAuditEntryInput[] = [];
    const result = await run(
      {
        roles: [
          analyst,
          { name: 'editor', config: { overrides: { memory: { charLimit: 'lots' } } } },
          { name: 'viewer' },
        ],
      },
      entries,
    );

    expect(result).toMatchObject({
      ok: false,
      applied: 3,
      error: {
        code: 'DEPLOY_STEP_FAILED',
        role: 'editor',
        step: 'config',
        cause: { code: 'CONFIG_OVERRIDE_INVALID' },
      },
    });
    expect(deploy.getDeployExitCode(result)).toBe(2);
    expect(await methods.getPartitionRole('editor')).not.toBeNull();
    expect(await storedConfig('editor')).toBeNull();
    expect(await methods.getPartitionRole('viewer')).toBeNull();
    expect(deploy.formatDeployReport(result, false).slice(-2)).toEqual([
      'editor: config failed with CONFIG_OVERRIDE_INVALID: memory.charLimit (invalid_type)',
      'Applied 3 of 5 planned changes; the rest were not applied.',
    ]);
  });

  it('answers a conflict when the profile changes between the plan and the write', async () => {
    const deps = deployDeps([]);
    const findConfigByPrincipal: typeof deps.findConfigByPrincipal = async (...args) => {
      const stored = await deps.findConfigByPrincipal(...args);
      await methods.writeConfigDocument(
        PrincipalType.ROLE,
        'analyst',
        {
          principalModel: PrincipalModel.ROLE,
          priority: 3,
          overrides: { memory: { charLimit: 100 } },
          tombstones: [],
          isActive: true,
        },
        data.ABSENT_CONFIG_REVISION,
      );
      return stored;
    };

    const result = await deploy.deployRoles(
      { roles: [{ name: 'analyst', config: analyst.config }] },
      { ...deps, findConfigByPrincipal },
      { dryRun: false, caller: { actor: ROBOT } },
    );

    expect(result).toMatchObject({
      ok: false,
      applied: 1,
      error: { step: 'config', cause: { code: 'CONFIG_VERSION_CONFLICT' } },
    });
    expect((await storedConfig('analyst'))?.overrides).toEqual({ memory: { charLimit: 100 } });
  });

  it('writes in the tenant partition it is given', async () => {
    await data.tenantStorage.run({ tenantId: 'other' }, () =>
      methods.createRoleByName({ name: 'analyst', description: 'Theirs' }),
    );
    const entries: RecordAuditEntryInput[] = [];
    const invalidated: Array<string | null> = [];

    const result = await run({ roles: [analyst] }, entries, { tenantId: 'acme', invalidated });

    expect(result).toMatchObject({ ok: true, applied: 2 });
    const [ours, theirs] = await Promise.all(
      ['acme', 'other'].map((tenantId) =>
        data.tenantStorage.run({ tenantId }, () => methods.getPartitionRole('analyst')),
      ),
    );
    expect(ours?.description).toBe('Reads prompts');
    expect(theirs?.description).toBe('Theirs');
    const config = await data.tenantStorage.run({ tenantId: 'acme' }, () =>
      storedConfig('analyst'),
    );
    expect(config?.tenantId).toBe('acme');
    expect(invalidated).toEqual(['acme']);
    expect(entries.map((entry) => entry.tenantId)).toEqual(['acme', 'acme']);
  });
});

describe('runRoleDeploy', () => {
  async function file(name: string, text: string): Promise<string> {
    const target = path.join(folder, name);
    await writeFile(target, text);
    return target;
  }

  function start(argv: string[]) {
    const lines: string[] = [];
    const entries: RecordAuditEntryInput[] = [];
    const { roleDeps, configDeps } = wiring(entries);
    return deploy
      .runRoleDeploy(argv, { roleDeps, configDeps, print: (line) => lines.push(line) })
      .then((code) => ({ code, lines, entries }));
  }

  it('applies a YAML file and names the actor label in the audit trail', async () => {
    const target = await file(
      'roles.yaml',
      [
        'roles:',
        '  - name: analyst',
        '    permissions:',
        '      PROMPTS: { USE: true }',
        '    config:',
        '      overrides:',
        '        memory: { charLimit: 500 }',
      ].join('\n'),
    );

    const { code, lines, entries } = await start([target, '--actor', 'ci']);

    expect(code).toBe(0);
    expect(lines).toEqual([
      'analyst: create (PROMPTS.USE=true); config create',
      'Applied 2 of 2 planned changes.',
    ]);
    expect(entries.map((entry) => entry.actor)).toEqual([
      { type: 'system', name: 'deploy-roles:ci' },
      { type: 'system', name: 'deploy-roles:ci' },
    ]);
  });

  it('plans a JSON file in a dry run', async () => {
    const target = await file('roles.json', JSON.stringify({ roles: [{ name: 'analyst' }] }));

    const { code, lines } = await start(['--dry-run', target]);

    expect(code).toBe(0);
    expect(lines).toEqual(['analyst: create', 'Dry run: nothing applied (1 planned).']);
    expect(await methods.getPartitionRole('analyst')).toBeNull();
  });

  it.each([
    ['no file', []],
    ['an unknown option', ['roles.yaml', '--force']],
    ['two files', ['a.yaml', 'b.yaml']],
  ])('prints the usage for %s', async (_case, argv) => {
    const { code, lines } = await start(argv);

    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Usage: npm run deploy:roles/);
  });

  it('reports a file it cannot parse without echoing its content', async () => {
    const target = await file('broken.yaml', 'roles:\n  - name: [sk-secret-value\n');

    const { code, lines } = await start([target]);

    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('broken.yaml');
    expect(lines[0]).not.toContain('sk-secret-value');
  });

  it('reports a missing file', async () => {
    const { code, lines } = await start([path.join(folder, 'missing.yaml')]);

    expect(code).toBe(1);
    expect(lines).toEqual([`Cannot read ${path.join(folder, 'missing.yaml')}`]);
  });
});
