/**
 * Runs the shared e2e scenarios (e2e-scenarios.ts) against in-memory orgs.
 *
 * The migration itself is the real thing - the same `main()` entry point, the
 * same config, the same solvers and IO events - but both orgs are fakes (see
 * fake-salesforce-org.ts and fake-test-org-schema.ts), so this suite needs no
 * scratch orgs, no build, no authentication and no network. e2e.test.ts runs
 * the very same scenarios against real orgs and the built CLI.
 *
 * Two things are necessarily different from the live suite: the migration runs
 * in this process rather than as a `node bundle.js` child process, and "the app
 * was closed unexpectedly" is simulated by aborting the pending input request
 * instead of killing a process.
 */

import { expect, test } from '@jest/globals';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { main } from '../app';
import { Options } from '../config';
import IOEvent from '../ioevent';
import { getFormatter } from '../ui/event-formatter';
import {
    E2EContext,
    FUSSY_FIELD_ERROR,
    InputHandler,
    MigrationRunResult,
    TestOrg,
    UNCOMPILABLE_APEX,
    cleanupMigrationArtifacts,
    createAccount,
    createBasicConfig,
    createFile,
    createRecord,
    defaultMatchers,
    extractFussyColumnSolver,
    fixAlwaysFailsSolver,
    insertAccount,
    readFile,
    toMigrationRunResult,
    writeApexScript
} from './e2e-harness';
import { e2eScenarios } from './e2e-scenarios';
import { STORE_KEY_ENV, dumpRecordStore } from '../record-store';
import { FakeSalesforceOrg, SalesforceError, createFakeClientFactory } from './fake-salesforce-org';
import { TARGET_ORG_ALIAS, createSourceOrg, createTargetOrg } from './fake-test-org-schema';

// The live suite prints everything the CLI writes to stdout. Here the whole run
// happens in-process, so the same firehose is opt-in.
const verbose = process.env.MIGR_TS_TEST_VERBOSE === '1';

function log(...args: any[]) {
    if (verbose) {
        console.log(...args);
    }
}

let sourceOrg: FakeSalesforceOrg;
let targetOrg: FakeSalesforceOrg;

beforeEach(() => {
    log(`starting test: ${expect.getState().currentTestName}`);
    // Every test gets a pair of empty orgs, so nothing leaks between tests.
    sourceOrg = createSourceOrg();
    targetOrg = createTargetOrg();
});

afterEach(() => {
    cleanupMigrationArtifacts(TARGET_ORG_ALIAS);
});

/** Adapts an in-memory org to the interface the scenarios are written against. */
class MockTestOrg implements TestOrg {
    constructor(private readonly org: FakeSalesforceOrg) {}

    get alias() {
        return this.org.alias;
    }

    get instanceUrl() {
        return this.org.instanceUrl;
    }

    get accessToken() {
        return this.org.accessToken;
    }

    async create(sObjectType: string, fields: any = {}) {
        const record = this.org.create(sObjectType, fields);
        log(record);
        return { id: record.id };
    }

    async createAll(sObjectType: string, records: any[]) {
        return records.map(fields => ({ id: this.org.create(sObjectType, fields).id }));
    }

    async update(sObjectType: string, changes: any) {
        this.org.update(sObjectType, changes);
    }

    async updateAll(sObjectType: string, records: any[]) {
        for (const record of records) {
            this.org.update(sObjectType, record);
        }
    }

    async delete(sObjectType: string, recordId: string) {
        this.org.delete(sObjectType, recordId);
    }

    async retrieve(sObjectType: string, recordId: string) {
        return this.org.retrieve(sObjectType, recordId);
    }

    async retrieveBlob(sObjectType: string, recordId: string, fieldName: string) {
        return this.org.retrieveBlob(sObjectType, recordId, fieldName);
    }

    async findIds(sObjectType: string, conditions: Record<string, any>) {
        return this.org.find(sObjectType, conditions).map(record => ({ Id: record.Id }));
    }

    async query(soql: string) {
        return this.org.query(soql);
    }
}

/** Raised in place of killing the CLI process when a scenario asks the app to exit. */
class SimulatedExit extends Error {}

/**
 * The record store every run gets unless its config names one - see the second
 * pass over the scenarios below.
 */
let defaultRecordStore: Options['recordStore'];

const DISK_RECORD_STORE: Options['recordStore'] = { type: 'sqlite', encrypt: true };

/** Record stores a run left in the working directory, which none should. */
function leftoverRecordStores(): string[] {
    const dirs = ['.', './custom_history_test_dir'].filter(dir => fs.existsSync(dir));
    return dirs.flatMap(dir => fs.readdirSync(dir).filter(file => file.includes('__records.')).map(file => `${dir}/${file}`));
}

async function runMigration(config: any, inputHandler: InputHandler = ['y'], outputFile?: string): Promise<MigrationRunResult> {
    const capturedOutput: IOEvent[] = [];
    const queuedInputs = Array.isArray(inputHandler) ? [...inputHandler] : null;
    // main.ts writes the same debug-formatted lines it prints to --output-file
    const formatter = getFormatter(true);
    const outputLines: string[] = [];
    let exitCalled = false;

    const onOutput = (event: IOEvent) => {
        log(formatter(event));
        capturedOutput.push(event);
        outputLines.push(formatter(event) + '\n');
    };

    const onInput = (event: IOEvent): Promise<string> => {
        capturedOutput.push(event);
        if (queuedInputs) {
            const input = queuedInputs.shift();
            if (input === undefined) {
                return Promise.reject(new Error(`Unexpected input request: type="${event.type}", data=${JSON.stringify(event.data)}`));
            }
            log(`sending input: ${input}`);
            return Promise.resolve(input);
        }
        return new Promise<string>((resolve, reject) => {
            const sendInput = (input: string) => {
                log(`sending input: ${input}`);
                resolve(input);
            };
            const exit = () => {
                exitCalled = true;
                reject(new SimulatedExit('app closed'));
            };
            try {
                const result = (inputHandler as Exclude<InputHandler, string[]>)(event, sendInput, exit);
                if (result && typeof result.then === 'function') {
                    result.catch(reject);
                }
            } catch (error) {
                reject(error);
            }
        });
    };

    try {
        const options = (defaultRecordStore && config.recordStore === undefined ? { ...config, recordStore: defaultRecordStore } : config) as Options;
        await main(options, onOutput, onInput, createFakeClientFactory([sourceOrg, targetOrg]));
    } catch (error) {
        if (!(error instanceof SimulatedExit)) {
            throw error;
        }
    } finally {
        if (outputFile) {
            fs.writeFileSync(outputFile, outputLines.join(''));
        }
    }

    return toMigrationRunResult(capturedOutput, exitCalled);
}

function createContext(): E2EContext {
    return {
        sourceOrg: new MockTestOrg(sourceOrg),
        targetOrg: new MockTestOrg(targetOrg),
        runMigration
    };
}

for (const e2eScenario of e2eScenarios) {
    test(e2eScenario.name, async () => {
        await e2eScenario.run(createContext());
    });
}

// Every scenario again, with the records in an encrypted database on disk. What
// the store hands back from there is a copy, so a change the engine makes to a
// record and forgets to write back is lost - which in memory, where the store
// hands back the record itself, nothing would notice.
describe('with the records stored on disk, encrypted', () => {
    beforeEach(() => {
        defaultRecordStore = DISK_RECORD_STORE;
    });

    afterEach(() => {
        defaultRecordStore = undefined;
        const leftovers = leftoverRecordStores();
        leftovers.forEach(file => fs.unlinkSync(file));
        expect(leftovers).toEqual([]);
    });

    for (const e2eScenario of e2eScenarios) {
        test(e2eScenario.name, async () => {
            await e2eScenario.run(createContext());
        });
    }
});

// The tests below live here rather than in the shared scenarios because the
// failures they assert on are thrown errors: in this context that surfaces as a
// rejected main(), while the live CLI turns it into a FATAL line and a non-zero
// exit code - which the live harness reads as the run itself having failed.

// Without fullAuto a failing before script is put to the user (see the shared
// scenarios); with it there is no one to ask, and the failure is fatal.
test('a failing apex script before a fullAuto migration stops it before anything is inserted', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        fullAuto: { enabled: true, unhandledErrorBehavior: 'skip' },
        apex: {
            beforeMigration: [writeApexScript('before', [UNCOMPILABLE_APEX])],
            afterMigration: [writeApexScript('after', [insertAccount('after')])]
        }
    }), [])).rejects.toThrow(/Apex script .* \(apex\.beforeMigration\) failed/);

    // the failed script was rolled back, so the after scripts have nothing to undo
    expect(targetOrg.records('Account')).toHaveLength(0);
});

test('a fatal apex script failure before a fullAuto migration still runs the after scripts once a before script ran', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg, 'source account');

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        fullAuto: { enabled: true, unhandledErrorBehavior: 'skip' },
        apex: {
            beforeMigration: [
                writeApexScript('before1', [insertAccount('before')]),
                writeApexScript('before2', [UNCOMPILABLE_APEX])
            ],
            afterMigration: [writeApexScript('after', [insertAccount('after')])]
        }
    }), [])).rejects.toThrow(/Apex script .*before2.* \(apex\.beforeMigration\) failed/);

    expect(targetOrg.records('Account').map(record => record.Name).sort()).toEqual(['after', 'before']);
});

test('a failing apex script after the migration is let out only once the run has finished', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        apex: { afterMigration: [writeApexScript('after', [UNCOMPILABLE_APEX])] }
    }))).rejects.toThrow(/Apex script .* \(apex\.afterMigration\) failed/);

    // The migration itself is untouched by the failing script: it ran to the end,
    // and the history file it leaves behind is what a re-run picks up.
    expect(targetOrg.records('Account')).toHaveLength(1);
    expect(Object.values(JSON.parse(fs.readFileSync(`${TARGET_ORG_ALIAS}__history.json`, 'utf8')))).toContain(targetOrg.records('Account')[0].Id);
});

test('apex scripts are refused for a file export, which has no target org to run them in', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration({
        sourceOrg: ctx.sourceOrg.alias,
        targetFile: './test-output.json',
        recordIds: [account.id],
        matchers: defaultMatchers,
        apex: { beforeMigration: [writeApexScript('before', [insertAccount('never runs')])] }
    })).rejects.toThrow(/cannot be combined with targetFile or targetSqlite/);
});

test('a missing apex script fails the run before it fetches anything', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        apex: { afterMigration: ['./apex_test_does_not_exist.apex'] }
    }))).rejects.toThrow(/Apex script not found: \.\/apex_test_does_not_exist\.apex/);
});

test('a value lookup naming a field that does not exist fails the run before it fetches anything', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        valueLookups: { Account: [{ field: 'Related_Ref__c', sObjectType: 'Custom_Object_C__c', matchField: 'No_Such_Field__c' }] }
    }))).rejects.toThrow(/Value lookup field No_Such_Field__c not found in SObject Custom_Object_C__c/);
});

test('a record query that fails stops the run before it fetches anything', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        recordQueries: ['SELECT Id FROM Account WHERE Name LIKE \'%x%\'']
    }))).rejects.toThrow(/Record query failed \(SELECT Id FROM Account WHERE Name LIKE '%x%'\)/);

    expect(targetOrg.records('Account')).toHaveLength(0);
});

test('record queries are refused for a file source, which has no org to query', async () => {
    const ctx = createContext();

    await expect(ctx.runMigration({
        sourceFile: './test-output.json',
        targetOrg: ctx.targetOrg.alias,
        recordQueries: ['SELECT Id FROM Account'],
        matchers: defaultMatchers
    })).rejects.toThrow(/recordQueries need a source org to query/);
});

test('full auto without an unhandled error behavior fails the run rather than dropping records', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        fullAuto: { enabled: true }
    }))).rejects.toThrow(/fullAuto\.enabled needs fullAuto\.unhandledErrorBehavior/);
});

test('a misspelled unhandled error behavior fails the run instead of quietly meaning skip', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        fullAuto: { enabled: true, unhandledErrorBehavior: 'saveAndExist' }
    }))).rejects.toThrow(/fullAuto\.unhandledErrorBehavior must be 'skip' or 'saveAndExit', not 'saveAndExist'/);
});

test('an exact solver that could never capture fails the run instead of matching errors and resolving none', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        solvers: [{ action: 'match', message: 'duplicates value on record', exact: true }]
    }))).rejects.toThrow(/'match' solver reads the id it matches on out of a capture group/);

    await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
        solvers: [{ action: 'extract_column', message: FUSSY_FIELD_ERROR, exact: true, replaceWith: null }]
    }))).rejects.toThrow(/'extract_column' solver reads the column name out of a capture group/);
});

// Also a thrown error, and the one way to tell that the export is awaited: writing
// it is the last thing a run does, so an unawaited write would leave main() to
// resolve as if the run had succeeded and let the failure escape the process.
test('an export that cannot be written fails the run', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    await expect(ctx.runMigration({
        sourceOrg: ctx.sourceOrg.alias,
        targetSqlite: './no_such_directory/test-output.db',
        recordIds: [account.id],
        matchers: defaultMatchers
    })).rejects.toThrow(/unable to open database file/);
});

// Lives here rather than in the shared scenarios because it reads the progress
// events themselves, which the live suite only sees as formatted log lines.
test('fetch progress counts the records per fetch depth', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);
    await ctx.sourceOrg.createAll('Contact', [
        { LastName: 'Depth-1', AccountId: account.id },
        { LastName: 'Depth-2', AccountId: account.id }
    ]);

    const { capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, [account.id], {
        relationships: { Account: [{ name: 'Contacts' }] },
        relatedRecordDepthLimit: 2
    }));

    const progress = capturedOutput.filter(event => event.type === 'records_so_far');
    for (const event of progress) {
        const counted = Object.values(event.data.countsByDepth as Record<number, number>).reduce((sum, n) => sum + n, 0);
        expect(counted).toBe(event.data.count);
    }
    // 1: the Account. 2: its two Contacts and the User owning it. 3: that User's
    // Profile - past the limit, which stops relationship queries, not lookups.
    const last = progress[progress.length - 1].data;
    expect(last.countsByDepth).toEqual({ 1: 1, 2: 3, 3: 1 });

    const fetched = capturedOutput.find(event => event.type === 'fetched_records')!.data;
    expect(fetched.countsByDepth).toEqual(last.countsByDepth);
});

// Lives here rather than in the shared scenarios because it reads concurrency off
// the order of IO events, which only an in-process run delivers without delay. A
// query job announces its query before its first await, so with three in flight
// three Account queries go out before the first of them comes back.
test('matcher queries run maxConcurrentRequests at a time', async () => {
    const ctx = createContext();
    const names = Array.from({ length: 15 }, (_, i) => `Parallel-${i}`);
    const sourceIds = (await ctx.sourceOrg.createAll('Account', names.map(Name => ({ Name })))).map(result => result.id);
    const targetIds = (await ctx.targetOrg.createAll('Account', names.map(Name => ({ Name })))).map(result => result.id);

    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, sourceIds, {
        matchers: [...defaultMatchers, {
            sObjectType: 'Account',
            fieldMappings: [{ sourceField: 'Name', targetField: 'Name' }],
            whenMissing: 'create'
        }],
        maxConcurrentRequests: 3
    }));

    const accountEvents = capturedOutput.filter(event => event.data?.sObjectName === 'Account'
        && (event.type === 'querying_existing_record' || event.type === 'found_existing_record'));
    const firstFound = accountEvents.findIndex(event => event.type === 'found_existing_record');
    expect(firstFound).toBe(3);
    expect(accountEvents.filter(event => event.type === 'found_existing_record')).toHaveLength(15);

    expect(targetOrg.records('Account')).toHaveLength(15);
    expect(sourceIds.map(id => parsedOutput.allMigratedRecords[id])).toEqual(targetIds);
});

// The next three read concurrency off event order the same way: the fake org does
// its work when called, so a batch announces itself (saving_records /
// updating_record) and is sent before the next one is, and its result comes back
// only once every request of the wave is out.
test('inserts send maxConcurrentBatches batches at a time', async () => {
    const insertEvents = async (maxConcurrentBatches?: number) => {
        const ctx = createContext();
        const names = Array.from({ length: 450 }, (_, i) => `Batch-${maxConcurrentBatches}-${i}`);
        const sourceIds = (await ctx.sourceOrg.createAll('Account', names.map(Name => ({ Name })))).map(result => result.id);
        const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, sourceIds, { maxConcurrentBatches }));
        for (const id of sourceIds) {
            expect(parsedOutput.allMigratedRecords[id]).toBeTruthy();
        }
        return capturedOutput.map(event => event.type).filter(type => type === 'saving_records' || type === 'saved_records');
    };

    // 450 Accounts are three batches: all three go out before the first comes back
    expect(await insertEvents(3)).toEqual(['saving_records', 'saving_records', 'saving_records', 'saved_records', 'saved_records', 'saved_records']);
    // and by default one at a time, as ever
    expect(await insertEvents()).toEqual(['saving_records', 'saved_records', 'saving_records', 'saved_records', 'saving_records', 'saved_records']);
    expect(targetOrg.records('Account')).toHaveLength(900);
});

test('updates send maxConcurrentBatches batches at a time', async () => {
    const ctx = createContext();
    // Every record is rejected on insert, fixed by the solver and so updated later
    // - where it is rejected again, fixed again and sent a second time.
    const sourceIds = (await ctx.sourceOrg.createAll('Custom_Object_D__c', Array.from({ length: 450 }, () => ({ Fussy_Field_1__c: 'fail' }))))
        .map(result => result.id);

    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, sourceIds, {
        solvers: [fixAlwaysFailsSolver],
        maxConcurrentBatches: 3
    }));

    const updatePass = capturedOutput.slice(capturedOutput.findIndex(event => event.type === 'updating_record'));
    // three batches out before the solver gets to the first failure that came back
    expect(updatePass.slice(0, 4).map(event => event.type)).toEqual(['updating_record', 'updating_record', 'updating_record', 'using_solver']);
    expect(updatePass.filter(event => event.type === 'updating_record')).toHaveLength(6);

    const targetRecords = targetOrg.records('Custom_Object_D__c');
    expect(targetRecords).toHaveLength(450);
    expect(targetRecords.every(record => record.Fussy_Field_1__c === 'ok')).toBe(true);
    expect(sourceIds.every(id => parsedOutput.allMigratedRecords[id])).toBe(true);
});

test('quitting at a failure keeps every record the batches sent with it created', async () => {
    const ctx = createContext();
    // The failing record is the first of the first batch, so everything created
    // alongside it - later in its batch and in the batches sent with it - is only
    // looked at after the run has already been asked to stop.
    const sourceIds = (await ctx.sourceOrg.createAll('Custom_Object_D__c', [
        { Fussy_Field_1__c: 'fail' },
        ...Array.from({ length: 449 }, () => ({}))
    ])).map(result => result.id);

    const { parsedOutput } = await ctx.runMigration(createBasicConfig(ctx, sourceIds, { maxConcurrentBatches: 3 }), ['y', 'h']);

    expect(targetOrg.records('Custom_Object_D__c')).toHaveLength(449);
    const [failed, ...created] = sourceIds;
    expect(parsedOutput.allMigratedRecords[failed]).toBeFalsy();
    for (const id of created) {
        expect(parsedOutput.allMigratedRecords[id]).toBeTruthy();
    }
});

/**
 * An error the org reports only while the record shares a request with others -
 * the kind a record cannot be fixed out of, only sent on its own.
 */
const BATCHED_ERROR = 'UNABLE_TO_LOCK_ROW: unable to obtain exclusive access to this record';

function failWhenBatched(operation: 'bulkCreate' | 'bulkUpdate', isLoner: (record: any) => boolean): void {
    const original = targetOrg[operation].bind(targetOrg);
    targetOrg[operation] = (records: any[]) => records.length === 1
        ? original(records)
        : records.map(record => isLoner(record)
            ? { id: '', success: false, errors: [{ message: BATCHED_ERROR, fields: [], statusCode: 'UNABLE_TO_LOCK_ROW' }] }
            : original([record])[0]);
}

/**
 * The loner and the Account the Contact looks up go in the first batch; the
 * loner's retry is ready at the same time as the Contact, so a plain retry would
 * batch the two together again.
 */
async function createLonerAndContact(ctx: E2EContext): Promise<{ loner: string, account: string, contact: string }> {
    const loner = (await createAccount(ctx.sourceOrg, 'Loner')).id;
    const account = (await createAccount(ctx.sourceOrg, 'Parent')).id;
    const contact = (await createRecord(ctx.sourceOrg, 'Contact', { LastName: 'Child', AccountId: account })).id;
    failWhenBatched('bulkCreate', record => record.Name === 'Loner');
    return { loner, account, contact };
}

function savedBatches(capturedOutput: IOEvent[], type: 'saving_records' | 'updating_record'): string[][] {
    return capturedOutput.filter(event => event.type === type).map(event => event.data.records.map((record: any) => record.Name ?? record.LastName));
}

test('a record retried separately is inserted in a request of its own', async () => {
    const ctx = createContext();
    const { loner, account, contact } = await createLonerAndContact(ctx);

    const prompts: string[] = [];
    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, [loner, contact]), async (ioEvent, sendInput) => {
        if (ioEvent.category === 'input' && ioEvent.type === 'confirm_migration') {
            sendInput('y');
        } else if (ioEvent.category === 'input' && ioEvent.type === 'insert_error') {
            prompts.push(ioEvent.data.recordId);
            sendInput('rs');
        }
    });

    expect(prompts).toEqual([loner]);
    // the retry goes first, alone; the Contact that became ready with it goes after
    expect(savedBatches(capturedOutput, 'saving_records')).toEqual([['Loner', 'Parent'], ['Loner'], ['Child']]);
    for (const id of [loner, account, contact]) {
        expect(parsedOutput.allMigratedRecords[id]).toBeTruthy();
    }
    expect(parsedOutput.errors[loner][0].fixed).toBe(true);
});

test('a plain retry batches the record with the others again', async () => {
    const ctx = createContext();
    const { loner, contact } = await createLonerAndContact(ctx);

    const answers = ['r', 'rs'];
    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, [loner, contact]), async (ioEvent, sendInput) => {
        if (ioEvent.category === 'input' && ioEvent.type === 'confirm_migration') {
            sendInput('y');
        } else if (ioEvent.category === 'input' && ioEvent.type === 'insert_error') {
            sendInput(answers.shift()!);
        }
    });

    expect(answers).toEqual([]);
    // the retry separately covers one attempt only: nothing is left to batch it with afterwards
    expect(savedBatches(capturedOutput, 'saving_records')).toEqual([['Loner', 'Parent'], ['Loner', 'Child'], ['Loner']]);
    expect(parsedOutput.allMigratedRecords[loner]).toBeTruthy();
});

test('a retry_separately solver sends the record on its own without asking', async () => {
    const ctx = createContext();
    const { loner, account, contact } = await createLonerAndContact(ctx);

    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, [loner, contact], {
        solvers: [{ action: 'retry_separately', message: 'UNABLE_TO_LOCK_ROW' }]
    }));

    expect(capturedOutput.filter(event => event.type === 'using_solver').map(event => event.data))
        .toEqual([{ recordId: loner, solver: 'UNABLE_TO_LOCK_ROW', solverAction: 'retry_separately' }]);
    expect(savedBatches(capturedOutput, 'saving_records')).toEqual([['Loner', 'Parent'], ['Loner'], ['Child']]);
    for (const id of [loner, account, contact]) {
        expect(parsedOutput.allMigratedRecords[id]).toBeTruthy();
    }
    expect(parsedOutput.errors[loner][0]).toMatchObject({ fixed: true, solver: { action: 'retry_separately' } });
});

test('a record whose update is retried separately is updated in a request of its own', async () => {
    const ctx = createContext();
    // "blocked" is only refused on create: the solver gets each record in, and the
    // update pass writes the value back.
    const sourceIds = (await ctx.sourceOrg.createAll('Custom_Object_D__c', ['Loner', 'Other 1', 'Other 2'].map(Name => ({ Name }))))
        .map(result => result.id);
    await ctx.sourceOrg.updateAll('Custom_Object_D__c', sourceIds.map(Id => ({ Id, Fussy_Field_1__c: 'blocked' })));
    const targetId = (name: string) => targetOrg.records('Custom_Object_D__c').find(record => record.Name === name)?.Id;
    failWhenBatched('bulkUpdate', record => record.Id === targetId('Loner'));
    // Other 1 fails its first update for a reason of its own, and is retried
    // plainly - so it is what the loner would be batched with the second time.
    const update = targetOrg.bulkUpdate.bind(targetOrg);
    let otherFailed = false;
    targetOrg.bulkUpdate = (records: any[]) => update(records).map((result, i) => {
        if (records[i].Id !== targetId('Other 1') || otherFailed) {
            return result;
        }
        otherFailed = true;
        return { id: '', success: false, errors: [{ message: 'Something else', fields: [], statusCode: 'UNKNOWN_EXCEPTION' }] };
    });

    const prompts: string[] = [];
    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, sourceIds, { solvers: [extractFussyColumnSolver('ok')] }), async (ioEvent, sendInput) => {
        if (ioEvent.category === 'input' && ioEvent.type === 'confirm_migration') {
            sendInput('y');
        } else if (ioEvent.category === 'input' && ioEvent.type === 'update_error') {
            prompts.push(ioEvent.data.recordId);
            sendInput(ioEvent.data.recordId === sourceIds[0] ? 'rs' : 'r');
        }
    });

    expect(prompts).toEqual([sourceIds[0], sourceIds[1]]);
    const updates = capturedOutput.filter(event => event.type === 'updating_record').map(event => event.data.records.map((record: any) => record.Id));
    // the first pass sends all three; the second the loner on its own, then Other 1
    expect(updates).toEqual([[targetId('Loner'), targetId('Other 1'), targetId('Other 2')], [targetId('Loner')], [targetId('Other 1')]]);
    expect(targetOrg.records('Custom_Object_D__c').map(record => record.Fussy_Field_1__c)).toEqual(['blocked', 'blocked', 'blocked']);
    expect(parsedOutput.errors[sourceIds[0]].find((error: any) => error.phase === 'update')).toMatchObject({ fixed: true });
});

test('a batch limit that is not a positive whole number fails the run', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    for (const maxConcurrentBatches of [0, -1, 1.5, '3']) {
        await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], { maxConcurrentBatches })))
            .rejects.toThrow(/maxConcurrentBatches must be a positive whole number/);
    }
});

// The next few count the requests the fetch makes, which only the in-memory org
// can tell.
test('records of one SObject are fetched fetchBatchSize at a time', async () => {
    const fetchCounts = async (fetchBatchSize?: number) => {
        sourceOrg = createSourceOrg();
        targetOrg = createTargetOrg();
        const ctx = createContext();
        const sourceIds = (await ctx.sourceOrg.createAll('Account', Array.from({ length: 450 }, (_, i) => ({ Name: `Fetch-${i}` }))))
            .map(result => result.id);
        const { parsedOutput } = await ctx.runMigration(createBasicConfig(ctx, sourceIds, { fetchBatchSize }));
        expect(sourceIds.every(id => parsedOutput.allMigratedRecords[id])).toBe(true);
        return { many: sourceOrg.requestCounts['retrieveMany:Account'], single: sourceOrg.requestCounts['retrieve:Account'] };
    };

    expect(await fetchCounts()).toEqual({ many: 3, single: undefined });
    expect(await fetchCounts(450)).toEqual({ many: 1, single: undefined });
    expect(await fetchCounts(1)).toEqual({ many: undefined, single: 450 });
});

// A wave comes back a batch per request and what is done with each record after
// that only awaits what is at hand, so nothing but the fetch itself hands the
// event loop back - and the in-memory org never does. A UI spending a couple of
// milliseconds on every arriving record then holds the loop for the whole wave,
// and the TUI's frames and spinner, which are timers, never get to run.
test('a large fetch wave hands the event loop back while its records are processed', async () => {
    const ctx = createContext();
    const sourceIds = (await ctx.sourceOrg.createAll('Account', Array.from({ length: 100 }, (_, i) => ({ Name: `Wave-${i}` }))))
        .map(result => result.id);

    let ticks = 0;
    let ticksAtFirstRecord: number | null = null;
    let ticksAtLastRecord = 0;
    const ticker = setInterval(() => ticks++, 5);
    try {
        const onOutput = (event: IOEvent) => {
            if (event.type !== 'records_so_far' || !event.data?.record) {
                return;
            }
            ticksAtFirstRecord ??= ticks;
            ticksAtLastRecord = ticks;
            const until = Date.now() + 2;
            while (Date.now() < until) {
                // what a busy UI costs per record
            }
        };
        await main(createBasicConfig(ctx, sourceIds) as Options, onOutput, async () => 'y', createFakeClientFactory([sourceOrg, targetOrg]));
    } finally {
        clearInterval(ticker);
    }

    expect(ticksAtFirstRecord).not.toBeNull();
    // ~200ms of records: the 5ms ticker fires several times unless the loop is held throughout
    expect(ticksAtLastRecord - ticksAtFirstRecord!).toBeGreaterThanOrEqual(2);
});

test('a record missing from a fetch batch is reported and the rest of the batch migrates', async () => {
    const ctx = createContext();
    const [kept, deleted] = await ctx.sourceOrg.createAll('Account', [{ Name: 'Kept' }, { Name: 'Deleted' }]);
    await ctx.sourceOrg.delete('Account', deleted.id);

    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, [kept.id, deleted.id]));

    expect(parsedOutput.allMigratedRecords[kept.id]).toBeTruthy();
    expect(capturedOutput.filter(event => event.type === 'record_not_found').map(event => event.data.recordId)).toEqual([deleted.id]);
    expect(sourceOrg.requestCounts['retrieve:Account']).toBeUndefined();
});

test('a fetch batch the org refuses is retrieved one record at a time', async () => {
    const ctx = createContext();
    const sibling = await createAccount(ctx.sourceOrg, 'Sibling');
    // Same key prefix as an Account, wrong checksum: a single retrieve says the id
    // is malformed, and a collection retrieve with it refuses the whole batch.
    const malformed = sibling.id.slice(0, 15) + (sibling.id.endsWith('ZZZ') ? 'YYY' : 'ZZZ');
    const parent = await createRecord(ctx.sourceOrg, 'Account', { Name: 'Parent', Description: `${sibling.id} ${malformed}` });

    const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, [parent.id]));

    expect(parsedOutput.allMigratedRecords[parent.id]).toBeTruthy();
    expect(parsedOutput.allMigratedRecords[sibling.id]).toBeTruthy();
    expect(capturedOutput.filter(event => event.type === 'malformed_id').map(event => event.data.recordId)).toEqual([malformed]);
    // Two batches - the parent, then the sibling with the malformed id - and the
    // refused one again record by record.
    expect(sourceOrg.requestCounts['retrieveMany:Account']).toBe(2);
    expect(sourceOrg.requestCounts['retrieve:Account']).toBe(2);
});

test('an SObject whose fetch batch is refused for its fields is retrieved one record at a time from then on', async () => {
    const ctx = createContext();
    const child = await createAccount(ctx.sourceOrg, 'Child');
    const parent = await createRecord(ctx.sourceOrg, 'Account', { Name: 'Parent', Description: child.id });
    jest.spyOn(sourceOrg, 'retrieveMany').mockImplementation(() => {
        throw new SalesforceError('No such column on entity', 'INVALID_FIELD');
    });

    const { parsedOutput } = await ctx.runMigration(createBasicConfig(ctx, [parent.id]));

    expect(parsedOutput.allMigratedRecords[parent.id]).toBeTruthy();
    expect(parsedOutput.allMigratedRecords[child.id]).toBeTruthy();
    // refused once, for the parent; the child's wave does not try again
    expect(sourceOrg.requestCounts['retrieveMany:Account']).toBe(1);
    expect(sourceOrg.requestCounts['retrieve:Account']).toBe(2);
});

test('records carrying files are fetched one at a time, so their files still come along', async () => {
    const ctx = createContext();
    const file = await createFile(ctx.sourceOrg, 'batched', 'file contents');

    const { parsedOutput } = await ctx.runMigration(createBasicConfig(ctx, [file.versionId]));

    expect(await readFile(ctx.targetOrg, parsedOutput.allMigratedRecords[file.versionId])).toBe('file contents');
    expect(sourceOrg.requestCounts['retrieveMany:ContentVersion']).toBeUndefined();
    expect(sourceOrg.requestCounts['retrieve:ContentVersion']).toBe(1);
});

test('relationship queries name a batch of parents each, and every child is credited to its own parent', async () => {
    const queryCounts = async (fetchBatchSize?: number) => {
        sourceOrg = createSourceOrg();
        targetOrg = createTargetOrg();
        const ctx = createContext();
        const accountIds = (await ctx.sourceOrg.createAll('Account', Array.from({ length: 450 }, (_, i) => ({ Name: `Parent-${i}` }))))
            .map(result => result.id);
        const contactIds = (await ctx.sourceOrg.createAll('Contact', accountIds.map((AccountId, i) => ({ LastName: `Child-${i}`, AccountId }))))
            .map(result => result.id);

        const { parsedOutput, capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, accountIds, {
            relationships: { Account: [{ name: 'Contacts' }] },
            relatedRecordDepthLimit: 2,
            fetchBatchSize
        }));

        expect(contactIds.every(id => parsedOutput.allMigratedRecords[id])).toBe(true);
        const retrieved = capturedOutput.find(event => event.type === 'retrieved_records')!.data.records;
        const originOf = new Map(retrieved.map((record: any) => [record.id, record.origin]));
        contactIds.forEach((contactId, i) => {
            expect(originOf.get(contactId)).toEqual({ from: accountIds[i], kind: 'child', name: 'Contacts' });
        });
        const counted = capturedOutput.filter(event => event.type === 'related_records')
            .reduce((sum, event) => sum + event.data.count, 0);
        expect(counted).toBe(450);
        return sourceOrg.requestCounts['select:Account'];
    };

    expect(await queryCounts()).toBe(3);
    // capped below fetchBatchSize: the query goes in the URL
    expect(await queryCounts(2000)).toBe(2);
    expect(await queryCounts(1)).toBe(450);
});

test('relationship queries stop at the depth limit', async () => {
    const ctx = createContext();
    const parent = await createAccount(ctx.sourceOrg, 'Parent');
    const child = await createRecord(ctx.sourceOrg, 'Account', { Name: 'Child', ParentId: parent.id });

    await ctx.runMigration(createBasicConfig(ctx, [child.id], {
        relationships: { Account: [{ name: 'ChildAccounts' }] },
        relatedRecordDepthLimit: 1
    }));

    expect(sourceOrg.requestCounts['select:Account']).toBeUndefined();
});

test('children past the first page of a relationship query are followed', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);
    const contactIds = (await ctx.sourceOrg.createAll('Contact', Array.from({ length: 5 }, (_, i) => ({ LastName: `Paged-${i}`, AccountId: account.id }))))
        .map(result => result.id);
    sourceOrg.childPageSize = 2;

    const { parsedOutput } = await ctx.runMigration(createBasicConfig(ctx, [account.id], {
        relationships: { Account: [{ name: 'Contacts' }] },
        relatedRecordDepthLimit: 2
    }));

    expect(contactIds.every(id => parsedOutput.allMigratedRecords[id])).toBe(true);
    expect(sourceOrg.requestCounts['queryMore:']).toBe(1);
});

test('a fetch batch size outside 1 to 2000 fails the run', async () => {
    const ctx = createContext();
    const account = await createAccount(ctx.sourceOrg);

    for (const fetchBatchSize of [0, 2001, 1.5, '3']) {
        await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], { fetchBatchSize })))
            .rejects.toThrow(/fetchBatchSize must be a whole number from 1 to 2000/);
    }
});

// Lives here rather than in the shared scenarios because the failure it asserts on
// is a thrown error: in this context that surfaces as a rejected main(), while the
// live CLI turns it into a FATAL line and a non-zero exit code.
test('a source missing a matcher field fails instead of matching an arbitrary record', async () => {
    const ctx = createContext();
    const custObjA = await ctx.sourceOrg.create('Custom_Object_A__c', {});

    await ctx.runMigration({
        sourceOrg: ctx.sourceOrg.alias,
        targetSqlite: 'test-output.db',
        recordIds: [custObjA.id],
        matchers: defaultMatchers
    });

    // an export made before non-creatable fields were exported: the User matcher
    // matches on Name, and the column is not there
    const db = new DatabaseSync('./test-output.db');
    try {
        db.exec('ALTER TABLE "User" DROP COLUMN "Name"');
    } finally {
        db.close();
    }

    await expect(ctx.runMigration({
        sourceSqlite: 'test-output.db',
        targetOrg: ctx.targetOrg.alias,
        recordIds: [custObjA.id],
        matchers: defaultMatchers
    })).rejects.toThrow(/\(User\) has no value for matcher field Name/);
});

// The record store's own life cycle, which the scenarios above only see the
// inside of: where it goes, that it goes away, and what a kept one holds.
describe('the record store on disk', () => {
    afterEach(() => {
        delete process.env[STORE_KEY_ENV];
    });

    test('is announced, and deleted once the run is over', async () => {
        const ctx = createContext();
        const account = await createAccount(ctx.sourceOrg);

        const { capturedOutput } = await ctx.runMigration(createBasicConfig(ctx, [account.id], {
            recordStore: { type: 'sqlite', encrypt: true }
        }));

        const opened = capturedOutput.find(event => event.type === 'record_store_opened');
        const closed = capturedOutput.find(event => event.type === 'record_store_closed');
        expect(opened?.data).toEqual({ path: expect.stringContaining(`${TARGET_ORG_ALIAS}__records.`), encrypted: true, keep: false });
        expect(closed?.data).toEqual({ path: opened?.data.path, deleted: true });
        expect(fs.existsSync(opened?.data.path)).toBe(false);
        expect(targetOrg.records('Account')).toHaveLength(1);
    });

    test('is deleted when the run fails', async () => {
        const ctx = createContext();
        const account = await createAccount(ctx.sourceOrg);

        await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
            recordStore: { type: 'sqlite', path: './test-record-store.db' },
            apex: { afterMigration: [writeApexScript('after', [UNCOMPILABLE_APEX])] }
        }))).rejects.toThrow(/apex\.afterMigration\) failed/);

        expect(fs.existsSync('./test-record-store.db')).toBe(false);
    });

    test('kept, still holds every record the run fetched, readable with its passphrase', async () => {
        const ctx = createContext();
        const account = await createAccount(ctx.sourceOrg, 'Kept Account');
        const contact = await ctx.sourceOrg.create('Contact', { LastName: 'Kept', AccountId: account.id });
        process.env[STORE_KEY_ENV] = 'correct horse battery staple';

        await ctx.runMigration(createBasicConfig(ctx, [contact.id], {
            recordStore: { type: 'sqlite', path: './test-record-store.db', keep: true, encrypt: true }
        }));

        const dump = dumpRecordStore('./test-record-store.db');
        expect(dump.queued).toEqual({});
        expect(dump.fetched[contact.id].LastName).toBe('Kept');
        expect(dump.fetched[account.id].Name).toBe('Kept Account');
        expect(targetOrg.records('Contact')).toHaveLength(1);
    });

    test('refuses to start over a store a run kept', async () => {
        const ctx = createContext();
        const account = await createAccount(ctx.sourceOrg);
        fs.writeFileSync('./test-record-store.db', '');

        await expect(ctx.runMigration(createBasicConfig(ctx, [account.id], {
            recordStore: { type: 'sqlite', path: './test-record-store.db' }
        }))).rejects.toThrow(/already exists/);

        expect(targetOrg.records('Account')).toHaveLength(0);
    });
});
