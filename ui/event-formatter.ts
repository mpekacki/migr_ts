import IOEvent, { JsonHelperContext } from '../ioevent';
import { describePathWithIds } from '../record-paths';
import { formatLevelCounts } from './tui/state';

function formatEvent(event: IOEvent): string {
    const d = event.data;
    switch (event.type) {
        case 'starting_migration':
            return `starting migration: ${JSON.stringify(d?.options)}`;
        case 'record_store_opened':
            return `keeping records in ${d?.encrypted ? 'encrypted ' : ''}store ${d?.path}${d?.keep ? ' (kept after the run)' : ''}`;
        case 'record_store_closed':
            return d?.deleted ? `deleted record store ${d?.path}` : `record store kept at ${d?.path}`;
        case 'describing_sobject':
            return `describing SObject ${d?.sObjectName}`;
        case 'checking_matchers':
            return 'checking matchers';
        case 'querying_records':
            return `querying records: ${d?.soql}`;
        case 'queried_records':
            return `records returned by query: ${d?.count}`;
        case 'records_so_far':
            return `records so far: ${d?.count}`;
        case 'fetching_record': {
            const via = Array.isArray(d?.path) ? describePathWithIds(d.path) : '';
            return `fetching record ${d?.recordId} of type ${d?.sObjectName}${via ? ` via ${via}` : ''}`;
        }
        case 'record_not_found':
            return `record ${d?.recordId} of type ${d?.sObjectName} does not exist in the source org`;
        case 'record_not_queryable':
            return `record ${d?.recordId} of type ${d?.sObjectName} is not queryable`;
        case 'malformed_id':
            return `record ${d?.recordId} of type ${d?.sObjectName} is malformed`;
        case 'querying_related_records':
            return `querying for related records: ${d?.soql}`;
        case 'related_records':
            return `related records of ${d?.relationshipName}: ${d?.count}`;
        case 'querying_value_lookup':
            return `querying for ${d?.kind === 'child' ? 'records naming' : 'records named by'} ${d?.sObjectName} ${d?.recordId} by value: ${d?.soql}`;
        case 'value_lookup_records':
            return `${d?.queriedSObjectType} records with ${d?.queriedField} matching: ${d?.count}`;
        case 'fetched_records': {
            const levels = formatLevelCounts(d?.countsByDepth);
            return `fetched ${d?.count} records${levels ? ` (${levels})` : ''}`;
        }
        case 'retrieved_records': {
            // How each record was reached is in its own fetching line; this one only
            // closes the list off.
            const counts: Record<string, number> = {};
            for (const record of d?.records ?? []) {
                counts[record.sObjectType] = (counts[record.sObjectType] || 0) + 1;
            }
            const total = (d?.records ?? []).length;
            return `retrieved ${total} records${total > 0 ? `: ${formatTypeCounts(counts)}` : ''}`;
        }
        case 'nothing_to_migrate': {
            const alreadyMigrated: Record<string, number> = d?.alreadyMigrated || {};
            const total = Object.values(alreadyMigrated).reduce((sum, n) => sum + n, 0);
            const because = total > 0
                ? ` - ${total} already migrated (${formatTypeCounts(alreadyMigrated)})`
                : '';
            return `nothing to migrate${because}`;
        }
        case 'confirm_migration':
            return formatConfirmMigration(d);
        case 'aborted':
            return 'aborted';
        case 'confirmation':
            return `confirmation: ${d?.confirmation}`;
        case 'finished':
            return formatFinished(d);
        case 'remaining_records':
            return `remaining records: ${d?.count}`;
        case 'record_settled':
            return `record settled, ${d?.count} remaining`;
        case 'querying_existing_record':
            return `querying for existing record: ${d?.soql}`;
        case 'found_existing_record':
            return `found existing record ${d?.recordId} of type ${d?.sObjectName}`;
        case 'skipping_record':
            return `skipping record ${d?.recordId} of type ${d?.sObjectName} because no existing record was found`;
        case 'mapping':
            return `mapping ${d?.field} to ${d?.match} for record ${d?.newRecordId} of type ${d?.sObjectName} - new value: ${d?.newValue}`;
        case 'creating_record':
            return `creating record ${d?.recordId} of type ${d?.sObjectName} with fields ${JSON.stringify(d?.record)}`;
        case 'saving_records': {
            const records = d?.records || [];
            const typeCounts = formatTypeCounts(d?.recordCountsByType);
            let jsonStr = JSON.stringify(records);
            if (jsonStr.length > 1000) {
                jsonStr = jsonStr.substring(0, 1000) + '...';
            }
            return `saving ${records.length} records (${typeCounts}): ${jsonStr}`;
        }
        case 'saved_records':
            return `saved records: ${JSON.stringify(d)}`;
        case 'created_record':
            return `created record ${d?.recordId}`;
        case 'skipping_previously_used_solvers':
            return `skipping previously used solvers: ${JSON.stringify(d?.usedSolvers)}`;
        case 'using_solver': {
            switch (d?.solverAction) {
                case 'match':
                    return `matching record ${d?.recordId} using solver: ${d?.solver}`;
                case 'skip':
                    return `skipping record ${d?.recordId} using solver: ${d?.solver}`;
                case 'extract_column':
                    return `extracting column name from error: ${d?.error}`;
                case 'append_random':
                    return `appending random to record ${d?.recordId} using solver: ${d?.solver}`;
                case 'retry_separately':
                    return `retrying record ${d?.recordId} separately using solver: ${d?.solver}`;
                default:
                    return `fixing using solver: ${d?.solverMessage}`;
            }
        }
        case 'saved_old_fields':
            return `saved old fields in toUpdateLater: ${JSON.stringify(d?.oldFields)}`;
        case 'error':
            return `error: ${d?.message}`;
        case 'hidden_error':
            return `error on record ${d?.recordId} hidden by solver`;
        case 'skipping_unhandled_error':
            return `skipping ${d?.phase === 'update' ? 'update of ' : ''}record ${d?.recordId}: skip all ${d?.untilEnd ? 'until end of run' : 'in this batch'}`;
        case 'insert_error':
        case 'update_error':
            return formatErrorPrompt(event.type === 'insert_error', d);
        case 'invalid_json':
            return 'invalid JSON, please try again';
        case 'invalid_regex':
            return 'invalid regex, please try again';
        case 'invalid_input':
            return `invalid input: ${d?.input}`;
        case 'looking_for_circular_dependencies':
            return `looking for circular dependencies among ${d?.records} records (${d?.dependencies} references) with required lookups ${JSON.stringify(d?.requiredLookupFieldsBySObjectType)}`;
        case 'circular_dependency_progress':
            return `looking for circular dependencies: ${d?.cleared} deferred so far, ${d?.stage === 'scc' ? 'mapping' : 'breaking cycles,'} ${d?.done}/${d?.total} records`;
        case 'found_circular_dependency':
            return `found circular dependency: ${JSON.stringify(d?.toClear)}`;
        case 'record_no_id':
            return `record ${d?.recordId} has no ID, skipping update`;
        case 'updating_record': {
            const records = d?.records || [];
            const typeCounts = formatTypeCounts(d?.recordCountsByType);
            let jsonStr = JSON.stringify(records);
            if (jsonStr.length > 1000) {
                jsonStr = jsonStr.substring(0, 1000) + '...';
            }
            return `updating ${records.length} records (${typeCounts}): ${jsonStr}`;
        }
        case 'downloading_file':
            return `downloading ${d?.field} of ${d?.sObjectName} ${d?.recordId}${d?.size !== undefined ? ` (${formatBytes(d.size)})` : ''}`;
        case 'file_too_large':
            return `${d?.field} of ${d?.sObjectName} ${d?.recordId} is ${formatBytes(d?.size)}, over the ${formatBytes(d?.limit)} limit - migrating the record without it`;
        case 'file_download_failed':
            return `could not download ${d?.field} of ${d?.sObjectName} ${d?.recordId}, migrating the record without it: ${formatErrorPayload(d?.error)}`;
        case 'file_document_mapped':
            return `file ${d?.versionId} created ContentDocument ${d?.newDocumentId} for ${d?.documentId}`;
        case 'file_document_unavailable':
            return `ContentDocument ${d?.documentId} was not migrated: its version ${d?.versionId} never landed`;
        case 'running_apex_script':
            return `running apex script ${d?.index}/${d?.total} ${d?.phase} migration: ${d?.filePath}`;
        case 'apex_script_done':
            return `apex script ${d?.filePath} finished`;
        case 'apex_script_failed':
            return `apex script ${d?.filePath} failed: ${d?.failure}`;
        case 'apex_script_error':
            return formatApexScriptPrompt(d);
        case 'apex_script_skipped':
            return `apex script ${d?.filePath} skipped`;
        case 'error_updating_record': {
            // Show the whole error payload (status code, fields, stack, ...), the way
            // the insert path logs its SaveErrors - interpolating the object here used
            // to print '[object Object]' and lose the message entirely. The values the
            // update was writing come after it: the message alone rarely says which
            // one the org objected to.
            const attempted = d?.fields ? ` (attempted values: ${JSON.stringify(d.fields)})` : '';
            return `error updating record ${d?.recordId} of type ${d?.sObjectName}: ${formatErrorPayload(d?.error)}${attempted}`;
        }
        default: {
            const data = typeof d === 'object' ? JSON.stringify(d, null, 2) : d;
            return data ? `${data}\n${event.type}` : event.type;
        }
    }
}

function formatBytes(bytes: number | undefined): string {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
        return 'unknown size';
    }
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(1)} ${units[unit]}`;
}

/** The follow-up question of the two answers that take JSON. */
function formatJsonPrompt(helper: JsonHelperContext): string {
    const what = helper.kind === 'fix'
        ? 'Enter the fields to change as JSON, e.g. {"Status": "Draft"}'
        : 'Enter the solver as JSON, e.g. {"action": "skip", "message": "..."}';
    return `Error: ${helper.error}\n${what}\nor press Enter on an empty line to build it step by step:`;
}

/**
 * The question put to the user when no solver could deal with an error, and the
 * answers it takes. The update pass offers one option fewer: there is no record
 * to match away to - the record an update is addressed to is the one the run
 * created - so `m` is not among its answers either.
 *
 * Without a record and a message the event is one of the follow-up questions:
 * the fields to change and the solver to add carry a `helper`, the record to
 * match carries nothing.
 */
function formatErrorPrompt(isInsert: boolean, d: any): string {
    if (!d?.recordId || !d?.error) {
        return d?.helper ? formatJsonPrompt(d.helper) : `Enter input:`;
    }
    const options = [
        { key: 'f', label: 'Fix' },
        { key: 'r', label: 'Retry' },
        { key: 'rs', label: 'Retry Separately' },
        { key: 'ra', label: 'Retry All' },
        ...(isInsert ? [{ key: 'm', label: 'Match' }] : []),
        { key: 'h', label: 'Save and Exit' },
        { key: 'a', label: 'Add Solver' },
        { key: 's', label: 'Skip' },
        { key: 'sa', label: 'Skip All' },
        { key: 'as', label: 'Auto Skip (until end of run)' }
    ];
    const optionsList = options.map(opt => `- ${opt.label} (${opt.key})`).join('\n');
    // show the whole error payload (status code, fields, ...) - the same data the activity log shows
    const errorText = d.errorDetails ? JSON.stringify(d.errorDetails) : d.error;
    const phase = isInsert ? 'inserting' : 'updating';
    return `recordId: ${d.recordId}, no solver found for error ${phase} record: ${errorText}\nPlease provide input to resolve the error:\nAvailable options:\n${optionsList}:`;
}

/**
 * The question put to the user when a before script fails. Nothing has been
 * migrated at this point, so aborting loses nothing but the run itself. Whether
 * the after scripts run on the way out is the user's call - there are two ways to
 * abort when there are after scripts - so the prompt lists the before scripts that
 * already ran, which are what the after scripts would be undoing.
 */
function formatApexScriptPrompt(d: any): string {
    const ranScripts: string[] = Array.isArray(d?.ranScripts) ? d.ranScripts : [];
    const ran = ranScripts.length > 0
        ? `Before scripts that already ran: ${ranScripts.join(', ')}`
        : 'No before script has run yet.';
    const abort = d?.hasAfterScripts
        ? [
            '- Abort (a) - stop the migration without running the afterMigration scripts',
            '- Abort and run after scripts (ar) - stop the migration, then run the afterMigration scripts:'
        ]
        : ['- Abort (a) - stop the migration:'];
    return [
        `apex script ${d?.filePath} (apex.beforeMigration) failed: ${d?.failure}`,
        `Nothing has been migrated yet. ${ran}`,
        'Available options:',
        '- Retry (r) - run the file again, so it can be fixed first',
        '- Skip (s) - continue without it',
        ...abort
    ].join('\n');
}

/** IO serializes errors to plain objects; anything else is printed as it comes. */
function formatErrorPayload(error: any): string {
    return error !== null && typeof error === 'object' ? JSON.stringify(error) : String(error);
}

function formatConfirmMigration(d: any): string {
    const lines: string[] = [];
    lines.push('=== Migration Summary ===');
    lines.push('');

    if (d?.source) {
        lines.push(`Source: ${d.source}`);
    }
    if (d?.target) {
        lines.push(`Target: ${d.target}`);
    }
    if (d?.source || d?.target) {
        lines.push('');
    }

    // Collect SObject type counts (top-level numeric properties)
    const typeCounts: Record<string, number> = {};
    const reservedKeys = ['matchers', 'source', 'target', 'alreadyMigrated'];
    for (const key of Object.keys(d || {})) {
        if (!reservedKeys.includes(key) && typeof d[key] === 'number') {
            typeCounts[key] = d[key];
        }
    }

    // Records by type with matcher action
    const matchers: Record<string, { whenMissing: string }> = d?.matchers || {};
    if (Object.keys(typeCounts).length > 0) {
        lines.push('Records to migrate:');
        const total = Object.values(typeCounts).reduce((sum, n) => sum + n, 0);
        const entries = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]);
        const maxTypeLen = Math.max(...entries.map(([k]) => k.length));
        const maxCountLen = Math.max(...entries.map(([, v]) => String(v).length));
        for (const [type, count] of entries) {
            const matcher = matchers[type];
            let action = 'create';
            if (matcher) {
                action = matcher.whenMissing === 'skip' ? 'match or skip' : 'match or create';
            }
            lines.push(`  ${type.padEnd(maxTypeLen)}  ${String(count).padStart(maxCountLen)}  (${action})`);
        }
        lines.push(`  ${'Total'.padEnd(maxTypeLen)}  ${String(total).padStart(maxCountLen)}`);
        lines.push('');
    }

    // Records already migrated in a previous run - excluded from this migration
    const alreadyMigrated: Record<string, number> = d?.alreadyMigrated || {};
    const alreadyMigratedEntries = Object.entries(alreadyMigrated).sort((a, b) => b[1] - a[1]);
    if (alreadyMigratedEntries.length > 0) {
        const alreadyMigratedTotal = alreadyMigratedEntries.reduce((sum, [, n]) => sum + n, 0);
        lines.push(`Already migrated (excluded): ${alreadyMigratedTotal}`);
        const maxTypeLen = Math.max(...alreadyMigratedEntries.map(([k]) => k.length));
        const maxCountLen = Math.max(...alreadyMigratedEntries.map(([, v]) => String(v).length));
        for (const [type, count] of alreadyMigratedEntries) {
            lines.push(`  ${type.padEnd(maxTypeLen)}  ${String(count).padStart(maxCountLen)}`);
        }
        lines.push('');
    }

    lines.push('Do you want to continue? (y/n)');
    return lines.join('\n');
}

function formatFinished(d: any): string {
    let data: any;
    try {
        data = typeof d === 'string' ? JSON.parse(d) : d;
    } catch {
        return 'finished';
    }
    if (!data) return 'finished';

    const lines: string[] = [];
    lines.push('');
    lines.push('=== Migration Complete ===');
    lines.push('');

    // Errors section
    type SummaryError = { message: string, fixed: boolean, solver?: { action: string, message: string }, fields?: Record<string, any> };
    const errors: Record<string, SummaryError[]> = data.errors || {};
    const allErrors: (SummaryError & { recordId: string })[] = [];
    for (const [recordId, errs] of Object.entries(errors)) {
        for (const err of errs) {
            allErrors.push({ recordId, ...err });
        }
    }

    if (allErrors.length > 0) {
        lines.push('Errors:');
        for (const err of allErrors) {
            let status: string;
            if (err.fixed) {
                const solverInfo = err.solver ? ` (${err.solver.action}: ${err.solver.message})` : '';
                status = `[fixed${solverInfo}]`;
            } else {
                status = '[unresolved]';
            }
            // The values the failing pass was writing, where it recorded them - an
            // update failure is only actionable next to the payload it rejected.
            const attempted = err.fields ? ` (attempted values: ${JSON.stringify(err.fields)})` : '';
            lines.push(`  ${err.recordId}: ${err.message}${attempted} ${status}`);
        }
        lines.push('');
    } else {
        lines.push('No errors.');
        lines.push('');
    }

    // Requested records section (at the end for visibility)
    const requestedRecords: Record<string, string> = data.requestedRecords || {};
    if (Object.keys(requestedRecords).length > 0) {
        lines.push('Requested records:');
        // Not Math.max(...ids): one argument per requested record overflows the
        // stack once there are a hundred thousand or so of them.
        const maxIdLen = Object.keys(requestedRecords).reduce((width, id) => Math.max(width, id.length), 0);
        for (const [oldId, newId] of Object.entries(requestedRecords)) {
            lines.push(`  ${oldId.padEnd(maxIdLen)}  ->  ${newId || '(not migrated)'}`);
        }
    }

    return lines.join('\n');
}

function formatTypeCounts(recordCountsByType: Record<string, number> | undefined): string {
    if (!recordCountsByType) return '';
    return Object.entries(recordCountsByType)
        .map(([type, count]) => `${count} ${type}`)
        .join(', ');
}

export function getFormatter(debug: boolean): (event: IOEvent) => string {
    if (debug) {
        // The fields a helper offers are the whole describe of an SObject: too much for a log line.
        return (event: IOEvent) => JSON.stringify(event.data?.helper
            ? { ...event, data: { ...event.data, helper: { ...event.data.helper, fields: undefined } } }
            : event);
    }
    return formatEvent;
}
