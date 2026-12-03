import IOEvent from '../ioevent';
import { getFormatter } from '../ui/event-formatter';

describe('event-formatter', () => {
    describe('getFormatter(false) - normal mode', () => {
        const format = getFormatter(false);

        it('should format starting_migration', () => {
            const event = new IOEvent('output', 'starting_migration', { options: { recordIds: ['123'] } });
            expect(format(event)).toBe('starting migration: {"recordIds":["123"]}');
        });

        it('should format finished with more requested records than a call takes arguments', () => {
            const requestedRecords: Record<string, string> = {};
            for (let i = 0; i < 200000; i++) {
                requestedRecords[`001${String(i).padStart(15, '0')}`] = '';
            }
            requestedRecords['001SHORT'] = '001NEW';
            const text = format(new IOEvent('output', 'finished', JSON.stringify({ errors: {}, requestedRecords })));
            // padded to the longest id
            expect(text).toContain('  001SHORT            ->  001NEW');
        });

        it('should format describing_sobject', () => {
            const event = new IOEvent('output', 'describing_sobject', { sObjectName: 'Account' });
            expect(format(event)).toBe('describing SObject Account');
        });

        it('should format checking_matchers', () => {
            const event = new IOEvent('output', 'checking_matchers');
            expect(format(event)).toBe('checking matchers');
        });

        it('should format querying_records and queried_records', () => {
            const soql = "SELECT Id FROM Account WHERE Industry = 'Banking'";
            expect(format(new IOEvent('output', 'querying_records', { soql }))).toBe(`querying records: ${soql}`);
            expect(format(new IOEvent('output', 'queried_records', { soql, count: 42 }))).toBe('records returned by query: 42');
        });

        it('should format records_so_far', () => {
            const event = new IOEvent('output', 'records_so_far', { count: 5 });
            expect(format(event)).toBe('records so far: 5');
        });

        it('should format fetched_records with the records per fetch level', () => {
            const event = new IOEvent('output', 'fetched_records', { count: 22, countsByDepth: { 2: 17, 1: 3, 3: 0, 4: 2 } });
            expect(format(event)).toBe('fetched 22 records (L1 3 · L2 17 · L4 2)');
        });

        it('should format fetched_records without levels', () => {
            expect(format(new IOEvent('output', 'fetched_records', { count: 4, countsByDepth: {} }))).toBe('fetched 4 records');
            expect(format(new IOEvent('output', 'fetched_records', { count: 4 }))).toBe('fetched 4 records');
        });

        it('should format fetching_record with the whole path that led to it', () => {
            const event = new IOEvent('output', 'fetching_record', {
                recordId: '500C',
                sObjectName: 'Case',
                path: [
                    { id: '001A', sObjectType: 'Account' },
                    { id: '003B', sObjectType: 'Contact', via: { kind: 'child', name: 'Contacts' } },
                    { id: '003C', sObjectType: 'Contact', via: { kind: 'lookup', name: 'ReportsToId' } },
                    { id: '500C', sObjectType: 'Case', via: { kind: 'child', name: 'Cases' } },
                ],
            });
            expect(format(event)).toBe('fetching record 500C of type Case via Account 001A > Contacts[] > Contact 003B > ReportsToId > Contact 003C > Cases[]');
        });

        it('should format fetching_record of a requested record', () => {
            const event = new IOEvent('output', 'fetching_record', { recordId: '001', sObjectName: 'Account', path: [{ id: '001', sObjectType: 'Account' }] });
            expect(format(event)).toBe('fetching record 001 of type Account');
            expect(format(new IOEvent('output', 'fetching_record', { recordId: '001', sObjectName: 'Account' }))).toBe('fetching record 001 of type Account');
        });

        it('should format retrieved_records as counts per type', () => {
            const event = new IOEvent('output', 'retrieved_records', {
                records: [
                    { id: '001A', sObjectType: 'Account' },
                    { id: '003B', sObjectType: 'Contact', origin: { from: '001A', kind: 'child', name: 'Contacts' } },
                    { id: '003C', sObjectType: 'Contact', origin: { from: '003B', kind: 'lookup', name: 'ReportsToId' } },
                ],
                fromFile: false,
            });
            expect(format(event)).toBe('retrieved 3 records: 1 Account, 2 Contact');
            expect(format(new IOEvent('output', 'retrieved_records', { records: [], fromFile: false }))).toBe('retrieved 0 records');
        });

        it('should format record_not_found', () => {
            const event = new IOEvent('output', 'record_not_found', { recordId: '001', sObjectName: 'Account' });
            expect(format(event)).toBe('record 001 of type Account does not exist in the source org');
        });

        it('should format saving_records with type counts and trimmed JSON', () => {
            const records = [
                { attributes: { type: 'Account' }, Id: '001', Name: 'Test' },
                { attributes: { type: 'Contact' }, Id: '003', Name: 'Contact1' }
            ];
            const event = new IOEvent('output', 'saving_records', {
                recordCountsByType: { Account: 1, Contact: 1 },
                records
            });
            const result = format(event);
            expect(result).toContain('saving 2 records');
            expect(result).toContain('1 Account');
            expect(result).toContain('1 Contact');
        });

        it('should trim saving_records JSON to 1000 characters', () => {
            const records = Array.from({ length: 50 }, (_, i) => ({
                attributes: { type: 'Account' },
                Id: `001xx00000${i}`,
                Name: 'A'.repeat(100)
            }));
            const event = new IOEvent('output', 'saving_records', {
                recordCountsByType: { Account: 50 },
                records
            });
            const result = format(event);
            expect(result).toContain('...');
        });

        it('should format insert_error with options', () => {
            const event = new IOEvent('input', 'insert_error', { recordId: '001', error: 'duplicate value' });
            const result = format(event);
            expect(result).toContain('recordId: 001');
            expect(result).toContain('duplicate value');
            expect(result).toContain('Fix (f)');
            expect(result).toContain('Skip (s)');
            expect(result).toContain('Retry Separately (rs)');
            expect(result).toContain('Skip All (sa)');
            expect(result).toContain('Auto Skip (until end of run) (as)');
        });

        it('should format skipping_unhandled_error', () => {
            expect(format(new IOEvent('output', 'skipping_unhandled_error', { recordId: '001', phase: 'insert', untilEnd: false })))
                .toBe('skipping record 001: skip all in this batch');
            expect(format(new IOEvent('output', 'skipping_unhandled_error', { recordId: '001', phase: 'update', untilEnd: true })))
                .toBe('skipping update of record 001: skip all until end of run');
        });

        it('should format insert_error with the full error payload when available', () => {
            const errorDetails = { statusCode: 'FAILED_ACTIVATION', message: 'Choose a valid contract status.', fields: ['Status'] };
            const event = new IOEvent('input', 'insert_error', { recordId: '800', error: errorDetails.message, errorDetails });
            const result = format(event);
            expect(result).toContain('recordId: 800');
            expect(result).toContain(JSON.stringify(errorDetails));
        });

        it('should format insert_error without recordId as generic input prompt', () => {
            const event = new IOEvent('input', 'insert_error', {});
            expect(format(event)).toBe('Enter input:');
        });

        it('should format update_error without the match option', () => {
            const event = new IOEvent('input', 'update_error', { recordId: '001', error: 'field is locked' });
            const result = format(event);
            expect(result).toContain('recordId: 001');
            expect(result).toContain('field is locked');
            expect(result).toContain('updating record');
            expect(result).toContain('Fix (f)');
            expect(result).toContain('Skip (s)');
            // an update is addressed to the record the run created - there is
            // nothing to match away to
            expect(result).not.toContain('Match (m)');
        });

        it('should format update_error without recordId as generic input prompt', () => {
            const event = new IOEvent('input', 'update_error', {});
            expect(format(event)).toBe('Enter input:');
        });

        it('should format error', () => {
            const event = new IOEvent('output', 'error', { message: 'something went wrong' });
            expect(format(event)).toBe('error: something went wrong');
        });

        it('should format aborted', () => {
            const event = new IOEvent('output', 'aborted');
            expect(format(event)).toBe('aborted');
        });

        it('should format running_apex_script', () => {
            const event = new IOEvent('output', 'running_apex_script', { phase: 'before', filePath: './setup.apex', index: 1, total: 2 });
            expect(format(event)).toBe('running apex script 1/2 before migration: ./setup.apex');
        });

        it('should format apex_script_done', () => {
            const event = new IOEvent('output', 'apex_script_done', { phase: 'after', filePath: './teardown.apex' });
            expect(format(event)).toBe('apex script ./teardown.apex finished');
        });

        it('should format apex_script_failed', () => {
            const event = new IOEvent('output', 'apex_script_failed', {
                phase: 'before',
                filePath: './setup.apex',
                failure: 'Unexpected token \'x\'. (line 3, column 1)',
                result: { compiled: false }
            });
            expect(format(event)).toBe('apex script ./setup.apex failed: Unexpected token \'x\'. (line 3, column 1)');
        });

        it('should format apex_script_error with both ways to abort when there are after scripts', () => {
            const event = new IOEvent('input', 'apex_script_error', {
                phase: 'before', filePath: './second.apex', failure: 'boom', ranScripts: ['./first.apex'], hasAfterScripts: true
            });
            const text = format(event);
            expect(text).toContain('apex script ./second.apex (apex.beforeMigration) failed: boom');
            expect(text).toContain('Before scripts that already ran: ./first.apex');
            expect(text).toContain('Retry (r)');
            expect(text).toContain('Skip (s)');
            expect(text).toContain('Abort (a) - stop the migration without running the afterMigration scripts');
            expect(text).toContain('Abort and run after scripts (ar) - stop the migration, then run the afterMigration scripts:');
        });

        it('should format apex_script_error with a single abort when there are no after scripts', () => {
            const event = new IOEvent('input', 'apex_script_error', {
                phase: 'before', filePath: './setup.apex', failure: 'boom', ranScripts: [], hasAfterScripts: false
            });
            const text = format(event);
            expect(text).toContain('No before script has run yet.');
            expect(text).toContain('Abort (a) - stop the migration:');
            expect(text).not.toContain('(ar)');
        });

        it('should format apex_script_skipped', () => {
            const event = new IOEvent('output', 'apex_script_skipped', { phase: 'before', filePath: './setup.apex' });
            expect(format(event)).toBe('apex script ./setup.apex skipped');
        });

        it('should format using_solver with fix action', () => {
            const event = new IOEvent('output', 'using_solver', { error: 'err', solverMessage: 'fix it', solverAction: 'fix' });
            expect(format(event)).toBe('fixing using solver: fix it');
        });

        it('should format using_solver with match action', () => {
            const event = new IOEvent('output', 'using_solver', { recordId: '001', solver: 'mySolver', solverAction: 'match' });
            expect(format(event)).toBe('matching record 001 using solver: mySolver');
        });

        it('should format using_solver with skip action', () => {
            const event = new IOEvent('output', 'using_solver', { recordId: '001', solver: 'mySolver', solverAction: 'skip' });
            expect(format(event)).toBe('skipping record 001 using solver: mySolver');
        });

        it('should format using_solver with extract_column action', () => {
            const event = new IOEvent('output', 'using_solver', { error: 'bad field', solverMessage: 'extract', solverAction: 'extract_column' });
            expect(format(event)).toBe('extracting column name from error: bad field');
        });

        it('should format using_solver with append_random action', () => {
            const event = new IOEvent('output', 'using_solver', { recordId: '001', solver: 'mySolver', solverAction: 'append_random' });
            expect(format(event)).toBe('appending random to record 001 using solver: mySolver');
        });

        it('should format using_solver with retry_separately action', () => {
            const event = new IOEvent('output', 'using_solver', { recordId: '001', solver: 'mySolver', solverAction: 'retry_separately' });
            expect(format(event)).toBe('retrying record 001 separately using solver: mySolver');
        });

        it('should format updating_record with type counts', () => {
            const records = [
                { attributes: { type: 'Account' }, Id: '001' }
            ];
            const event = new IOEvent('output', 'updating_record', {
                recordCountsByType: { Account: 1 },
                records
            });
            const result = format(event);
            expect(result).toContain('updating 1 records');
            expect(result).toContain('1 Account');
        });

        it('should format invalid_json', () => {
            const event = new IOEvent('output', 'invalid_json');
            expect(format(event)).toBe('invalid JSON, please try again');
        });

        it('should format invalid_regex', () => {
            const event = new IOEvent('output', 'invalid_regex');
            expect(format(event)).toBe('invalid regex, please try again');
        });

        it('should format nothing_to_migrate with the already migrated counts', () => {
            const event = new IOEvent('output', 'nothing_to_migrate', { alreadyMigrated: { Account: 1, Contact: 2 } });
            expect(format(event)).toBe('nothing to migrate - 3 already migrated (1 Account, 2 Contact)');
        });

        it('should format nothing_to_migrate when nothing was migrated before either', () => {
            const event = new IOEvent('output', 'nothing_to_migrate', { alreadyMigrated: {} });
            expect(format(event)).toBe('nothing to migrate');
        });

        it('should format confirm_migration with already migrated counts', () => {
            const event = new IOEvent('input', 'confirm_migration', {
                source: 'sourceOrg',
                target: 'targetOrg',
                matchers: {},
                alreadyMigrated: { Account: 2, Contact: 3 },
                Account: 1
            });
            const result = format(event);
            expect(result).toContain('Already migrated (excluded): 5');
            expect(result).toContain('Contact  3');
            expect(result).toContain('Account  2');
            // the already migrated counts must not be mixed into the records to migrate
            expect(result).toContain('Records to migrate:');
            expect(result).toMatch(/Total\s+1/);
        });

        it('should omit the already migrated section when nothing was migrated before', () => {
            const event = new IOEvent('input', 'confirm_migration', {
                source: 'sourceOrg',
                target: 'targetOrg',
                matchers: {},
                alreadyMigrated: {},
                Account: 1
            });
            expect(format(event)).not.toContain('Already migrated');
        });
    });

    describe('error_updating_record', () => {
        const format = getFormatter(false);

        it('should print the whole error payload, not [object Object]', () => {
            const event = new IOEvent('output', 'error_updating_record', {
                recordId: '001xx000003DGb0AAG',
                sObjectName: 'Account',
                error: {
                    message: 'insufficient access rights on cross-reference id',
                    errors: [{ message: 'insufficient access rights on cross-reference id', fields: ['ParentId'], statusCode: 'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY' }]
                }
            });
            const result = format(event);
            expect(result).toContain('error updating record 001xx000003DGb0AAG of type Account');
            expect(result).toContain('insufficient access rights on cross-reference id');
            expect(result).toContain('ParentId');
            expect(result).toContain('INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY');
            expect(result).not.toContain('[object Object]');
        });

        it('should print a non-object error as it comes', () => {
            const event = new IOEvent('output', 'error_updating_record', {
                recordId: '001', sObjectName: 'Account', error: 'connection reset'
            });
            expect(format(event)).toBe('error updating record 001 of type Account: connection reset');
        });

        it('should print the field values the update was writing', () => {
            const event = new IOEvent('output', 'error_updating_record', {
                recordId: '001',
                sObjectName: 'Account',
                error: { message: 'insufficient access rights on cross-reference id' },
                fields: { Id: '001TARGET', ParentId: '001MISSING' }
            });
            const result = format(event);
            expect(result).toContain('attempted values');
            expect(result).toContain('"ParentId":"001MISSING"');
        });
    });

    describe('getFormatter(true) - debug mode', () => {
        const format = getFormatter(true);

        it('should return JSON.stringify of the event', () => {
            const event = new IOEvent('output', 'checking_matchers');
            expect(format(event)).toBe(JSON.stringify(event));
        });

        it('should include data in JSON output', () => {
            const event = new IOEvent('output', 'error', { message: 'test' });
            const result = format(event);
            const parsed = JSON.parse(result);
            expect(parsed.type).toBe('error');
            expect(parsed.data.message).toBe('test');
        });
    });
});
