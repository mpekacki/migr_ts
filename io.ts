import { SObjectRecord, Schema } from "jsforce";
import { Options } from "./config";
import IOEvent, { IOEventType, JsonHelperContext } from "./ioevent";
import { OriginKind, PathStep, RetrievedRecord } from "./record-paths";

/**
 * The fields worth keeping off an error object. Deliberately a fixed list rather
 * than a spread of everything enumerable: a transport error can carry the whole
 * request/response graph, and that is both circular (the debug formatter
 * JSON.stringify's the event) and far more than anyone wants in a log line.
 */
const ERROR_FIELDS = ['name', 'errorCode', 'statusCode', 'fields', 'stack'] as const;

/**
 * Errors reach this layer in three shapes: a thrown Error, the array of SaveErrors
 * a composite call returns for one record, or a plain object built by hand. None
 * of them survives the trip to the UI as it is - `${err}` renders the objects as
 * '[object Object]', and JSON.stringify drops an Error's message and stack because
 * both are non-enumerable - so flatten every shape into a plain object carrying a
 * readable `message` next to whatever details came with it.
 */
export function serializeError(error: any): Record<string, any> {
    if (Array.isArray(error)) {
        const errors = error.map(serializeError);
        return { message: errors.map(e => e.message).join(', '), errors };
    }
    if (error === null || typeof error !== 'object') {
        return { message: String(error) };
    }
    const serialized: Record<string, any> = {
        message: typeof error.message === 'string' ? error.message : String(error)
    };
    for (const field of ERROR_FIELDS) {
        if (error[field] !== undefined) {
            serialized[field] = error[field];
        }
    }
    return serialized;
}

/**
 * Long enough for any field worth reading back in a log, short enough that a
 * file never reaches one.
 */
const MAX_LOGGED_FIELD_LENGTH = 500;

/**
 * The records as the log should carry them.
 *
 * A file field holds megabytes of base64 and the debug formatter serializes the
 * whole event, so its contents are replaced by their length: the log needs to
 * say that a file was sent, not repeat it. Records with nothing oversized in
 * them are passed through untouched rather than copied.
 */
function forLogging(records: any[]): any[] {
    return records.map(recordForLogging);
}

/**
 * The field values an update was writing, ready to be reported: everything the
 * payload carried except `attributes`, which says nothing the event's sObjectName
 * does not already say.
 */
export function updatedFields(record: Record<string, any>): Record<string, any> {
    return recordForLogging(Object.fromEntries(Object.entries(record).filter(([field]) => field !== 'attributes')));
}

/** One record's field values as the log should carry them. See forLogging. */
export function recordForLogging(record: any): any {
    let trimmed: any = null;
    for (const [field, value] of Object.entries(record)) {
        if (typeof value === 'string' && value.length > MAX_LOGGED_FIELD_LENGTH) {
            trimmed = trimmed ?? { ...record };
            trimmed[field] = `<${value.length} characters>`;
        }
    }
    return trimmed ?? record;
}

/**
 * Which pass of the migration an error came from. Structurally the same as
 * solvers.ts's SolverPhase and deliberately declared again rather than imported:
 * this layer depends on ioevent.ts and config.ts and on nothing above it.
 */
export type ErrorPhase = 'insert' | 'update';

/**
 * The input event carrying an error no solver could deal with. One per pass,
 * because the two do not offer the user the same way out - see the formatter.
 */
function errorEvent(phase: ErrorPhase): IOEventType {
    return phase === 'update' ? 'update_error' : 'insert_error';
}

class IO {
    private readonly onOutput: (output: IOEvent) => void;
    private readonly onInput: (input: IOEvent) => Promise<string>;

    constructor(onOutput: (output: IOEvent) => void, onInput: (input: IOEvent) => Promise<string>) {
        this.onOutput = onOutput;
        this.onInput = onInput;
    }

    private buildIOEvent(category: 'output' | 'input', type: IOEventType, data?: any) : IOEvent {
        return new IOEvent(category, type, data);
    }

    public startingMigration(options: Options) {
        this.onOutput(this.buildIOEvent('output', 'starting_migration', { options }));
    }

    /** Sent only for a store on disk: the run keeps its records in `path` until it ends. */
    public recordStoreOpened(path: string, encrypted: boolean, keep: boolean) {
        this.onOutput(this.buildIOEvent('output', 'record_store_opened', { path, encrypted, keep }));
    }

    /** `deleted` is false for a store the config asked to keep. */
    public recordStoreClosed(path: string, deleted: boolean) {
        this.onOutput(this.buildIOEvent('output', 'record_store_closed', { path, deleted }));
    }

    public describeSObject(sObjectName: string) {
        this.onOutput(this.buildIOEvent('output', 'describing_sobject', { sObjectName }));
    }

    public checkingMatchers() {
        this.onOutput(this.buildIOEvent('output', 'checking_matchers'));
    }

    /**
     * Fetching progress. Sent as each wave starts, and as each record arrives -
     * that one with the record itself, how it was reached included, so the
     * records view can be browsed while fetching is still going.
     */
    public recordsSoFar(count: number, depth?: number, countsByDepth?: Record<number, number>, record?: RetrievedRecord) {
        this.onOutput(this.buildIOEvent('output', 'records_so_far', { count, depth, countsByDepth, record }));
    }

    /** `path` runs from the record the fetch started at down to this one - see record-paths.ts. */
    public fetchingRecord(recordId: string, sObjectName: string, path: PathStep[]) {
        this.onOutput(this.buildIOEvent('output', 'fetching_record', { recordId, sObjectName, path }));
    }

    public recordNotFound(recordId: string, sObjectName: string) {
        this.onOutput(this.buildIOEvent('output', 'record_not_found', { recordId, sObjectName }));
    }

    public recordNotQueryable(recordId: string, sObjectName: string) {
        this.onOutput(this.buildIOEvent('output', 'record_not_queryable', { recordId, sObjectName }));
    }

    public malformedId(recordId: string, sObjectName: string) {
        this.onOutput(this.buildIOEvent('output', 'malformed_id', { recordId, sObjectName }));
    }

    /** One of `recordQueries`, about to run against the source org. */
    public queryingRecords(soql: string) {
        this.onOutput(this.buildIOEvent('output', 'querying_records', { soql }));
    }

    /** How many starting records a `recordQueries` entry returned. */
    public queriedRecords(soql: string, count: number) {
        this.onOutput(this.buildIOEvent('output', 'queried_records', { soql, count }));
    }

    /** A query for the children of a batch of records of one SObject, one or many. */
    public queryingForRelatedRecords(soql: string, sObjectName: string, recordIds: string[], relationships: string[]) {
        this.onOutput(this.buildIOEvent('output', 'querying_related_records', { soql, sObjectName, recordIds, relationships }));
    }

    /** How many children one relationship query found through a relationship, across its whole batch. */
    public relatedRecords(relationshipName: string, count: number) {
        this.onOutput(this.buildIOEvent('output', 'related_records', { relationshipName, count }));
    }

    /**
     * A value lookup of either direction: `kind` is `lookup` for the records the
     * fetched one names, `child` for the records naming it (`includeChildren`).
     */
    public queryingForValueLookup(
        soql: string, sObjectName: string, recordId: string, queriedSObjectType: string, queriedField: string, value: string, kind: OriginKind
    ) {
        this.onOutput(this.buildIOEvent('output', 'querying_value_lookup', {
            soql, sObjectName, recordId, queriedSObjectType, queriedField, value, kind
        }));
    }

    public valueLookupRecords(queriedSObjectType: string, queriedField: string, kind: OriginKind, count: number) {
        this.onOutput(this.buildIOEvent('output', 'value_lookup_records', { queriedSObjectType, queriedField, kind, count }));
    }

    public fetchedRecords(count: number, countsByDepth?: Record<number, number>) {
        this.onOutput(this.buildIOEvent('output', 'fetched_records', { count, countsByDepth }));
    }

    /**
     * Every record the fetch brought in and how each one was reached, sent once
     * fetching is over. Origins rather than whole paths: a path repeats every
     * record above it, and the UI rebuilds any of them from the origins alone.
     * `fromFile` says the records were loaded rather than fetched, so none of them
     * has an origin to show.
     */
    public retrievedRecords(records: RetrievedRecord[], fromFile: boolean) {
        this.onOutput(this.buildIOEvent('output', 'retrieved_records', { records, fromFile }));
    }

    public nothingToMigrate(alreadyMigrated: Record<string, number>) {
        this.onOutput(this.buildIOEvent('output', 'nothing_to_migrate', { alreadyMigrated }));
    }

    public async askForConfirmation(recordCountsBySObjectType: Record<string, any>) {
        const confirmation = await this.onInput(this.buildIOEvent('input', 'confirm_migration', recordCountsBySObjectType));
        this.confirmation(confirmation);
        return confirmation;
    }

    public aborted() {
        this.onOutput(this.buildIOEvent('output', 'aborted'));
    }

    public confirmation(confirmation: string) {
        this.onOutput(this.buildIOEvent('output', 'confirmation', { confirmation }));
    }

    public finished(data: string) {
        this.onOutput(this.buildIOEvent('output', 'finished', data));
    }

    public remainingRecords(count: number) {
        this.onOutput(this.buildIOEvent('output', 'remaining_records', { count }));
    }

    /**
     * One record left the queue - created, matched, skipped or given up on - and
     * `count` are still waiting. Unlike remainingRecords this says nothing about
     * where the run is, only how much is left.
     */
    public recordSettled(count: number) {
        this.onOutput(this.buildIOEvent('output', 'record_settled', { count }));
    }

    public queryingForExistingRecord(soql: string, sObjectName: string, recordId: string, conditions: Record<string, unknown>) {
        this.onOutput(this.buildIOEvent('output', 'querying_existing_record', { soql, sObjectName, recordId, conditions }));
    }

    public foundExistingRecord(recordId: string, sObjectName: string) {
        this.onOutput(this.buildIOEvent('output', 'found_existing_record', { recordId, sObjectName }));
    }

    public skippingRecord(recordId: string, sObjectName: string) {
        this.onOutput(this.buildIOEvent('output', 'skipping_record', { recordId, sObjectName }));
    }

    public mapping(field: string, match: string, newRecordId: string, sObjectName: string, newValue: string) {
        this.onOutput(this.buildIOEvent('output', 'mapping', { field, match, newRecordId, sObjectName, newValue }));
    }

    public creatingRecord(recordId: string, sObjectName: string, record: Record<string, string>) {
        this.onOutput(this.buildIOEvent('output', 'creating_record', { recordId, sObjectName, record }));
    }

    public savingRecords(chunk: Record<string, SObjectRecord<Schema, string>>) {
        const records = Object.values(chunk);
        const recordCountsByType: Record<string, number> = {};

        records.forEach(record => {
            const type = (record as any).attributes?.type || 'Unknown';
            recordCountsByType[type] = (recordCountsByType[type] || 0) + 1;
        });

        this.onOutput(this.buildIOEvent('output', 'saving_records', { recordCountsByType, records: forLogging(records) }));
    }

    public savedRecords(savedRecords: Array<{ id: string, success: boolean, errors: { message: string, fields: string[] }[] }>) {
        this.onOutput(this.buildIOEvent('output', 'saved_records', savedRecords));
    }

    public createdRecord(recordId: string) {
        this.onOutput(this.buildIOEvent('output', 'created_record', { recordId }));
    }

    public skippingPreviouslyUsedSolvers(usedSolvers: any[]) {
        this.onOutput(this.buildIOEvent('output', 'skipping_previously_used_solvers', { usedSolvers }));
    }

    public fixingUsingSolver(error: string, solverMessage: string, solverAction: string) {
        this.onOutput(this.buildIOEvent('output', 'using_solver', { error, solverMessage, solverAction }));
    }

    public savedOldFieldsInToUpdateLater(oldFields: Record<string, string>) {
        this.onOutput(this.buildIOEvent('output', 'saved_old_fields', { oldFields }));
    }

    public matchingRecordUsingSolver(recordId: string, solver: string) {
        this.onOutput(this.buildIOEvent('output', 'using_solver', { recordId, solver, solverAction: 'match' }));
    }

    public skippingRecordUsingSolver(recordId: string, solver: string) {
        this.onOutput(this.buildIOEvent('output', 'using_solver', { recordId, solver, solverAction: 'skip' }));
    }

    public extractingColumnFromError(error: string, solverMessage: string) {
        this.onOutput(this.buildIOEvent('output', 'using_solver', { error, solverMessage, solverAction: 'extract_column' }));
    }

    public appendingRandomToRecord(recordId: string, solver: string) {
        this.onOutput(this.buildIOEvent('output', 'using_solver', { recordId, solver, solverAction: 'append_random' }));
    }

    public retryingSeparatelyUsingSolver(recordId: string, solver: string) {
        this.onOutput(this.buildIOEvent('output', 'using_solver', { recordId, solver, solverAction: 'retry_separately' }));
    }

    public error(message: string) {
        this.onOutput(this.buildIOEvent('output', 'error', { message }));
    }

    public hidingError(recordId: string) {
        this.onOutput(this.buildIOEvent('output', 'hidden_error', { recordId }));
    }

    /** A failure no solver dealt with, skipped because the user answered skip all (`untilEnd`: for the rest of the run). */
    public skippingUnhandledError(recordId: string, phase: ErrorPhase, untilEnd: boolean) {
        this.onOutput(this.buildIOEvent('output', 'skipping_unhandled_error', { recordId, phase, untilEnd }));
    }

    public async askForInput(phase: ErrorPhase, recordId: string, message: string, errorDetails?: any): Promise<string> {
        return await this.onInput(this.buildIOEvent('input', errorEvent(phase), { recordId, error: message, errorDetails }));
    }

    public async askForFieldsToUpdate(phase: ErrorPhase, helper: JsonHelperContext): Promise<string> {
        return await this.onInput(this.buildIOEvent('input', errorEvent(phase), { helper }));
    }

    public invalidJson() {
        this.onOutput(this.buildIOEvent('output', 'invalid_json'));
    }

    /** Insert only: an update has no record to match away to. */
    public async askForMatch(): Promise<string> {
        return await this.onInput(this.buildIOEvent('input', 'insert_error', {}));
    }

    public async askForSolver(phase: ErrorPhase, helper: JsonHelperContext): Promise<string> {
        return await this.onInput(this.buildIOEvent('input', errorEvent(phase), { helper }));
    }

    public invalidRegex() {
        this.onOutput(this.buildIOEvent('output', 'invalid_regex'));
    }

    public invalidInput(input: string) {
        this.onOutput(this.buildIOEvent('output', 'invalid_input', { input }));
    }

    /** Counts, not the records themselves: the queue can run to tens of thousands, files included. */
    public lookingForCircularDependencies(requiredLookupFieldsBySObjectType: Record<string, string[]>, records: number, dependencies: number) {
        this.onOutput(this.buildIOEvent('output', 'looking_for_circular_dependencies', { requiredLookupFieldsBySObjectType, records, dependencies }));
    }

    /**
     * How far the scan has got. It is the one step of a run that can take a long
     * while with nothing else to say, so it says where it is instead of leaving
     * the screen on 'looking for circular dependencies' until it is done.
     */
    public circularDependencyProgress(progress: { stage: 'scc' | 'break', cleared: number, done: number, total: number }) {
        this.onOutput(this.buildIOEvent('output', 'circular_dependency_progress', { ...progress }));
    }

    public foundCircularDependency(toClear: { recordId: string, field: string }[]) {
        this.onOutput(this.buildIOEvent('output', 'found_circular_dependency', { toClear }));
    }

    public recordNoId(recordId: string) {
        this.onOutput(this.buildIOEvent('output', 'record_no_id', { recordId }));
    }

    public updatingRecord(chunk: Record<string, any>) {
        const records = Object.values(chunk);
        const recordCountsByType: Record<string, number> = {};

        records.forEach(record => {
            const type = (record as any).attributes?.type || 'Unknown';
            recordCountsByType[type] = (recordCountsByType[type] || 0) + 1;
        });

        this.onOutput(this.buildIOEvent('output', 'updating_record', { recordCountsByType, records: forLogging(records) }));
    }

    /**
     * `record` is the payload that was sent to the org. Without it the report names
     * the record and the message but not what the update was trying to write, which
     * is exactly what tells apart a bad lookup value from a validation rule.
     */
    public errorUpdatingRecord(recordId: string, sObjectName: string, error: any, record?: Record<string, any>) {
        const fields = record ? updatedFields(record) : undefined;
        this.onOutput(this.buildIOEvent('output', 'error_updating_record', { recordId, sObjectName, error: serializeError(error), fields }));
    }

    public downloadingFile(recordId: string, sObjectName: string, field: string, size?: number) {
        this.onOutput(this.buildIOEvent('output', 'downloading_file', { recordId, sObjectName, field, size }));
    }

    public fileTooLarge(recordId: string, sObjectName: string, field: string, size: number, limit: number) {
        this.onOutput(this.buildIOEvent('output', 'file_too_large', { recordId, sObjectName, field, size, limit }));
    }

    public fileDownloadFailed(recordId: string, sObjectName: string, field: string, error: any) {
        this.onOutput(this.buildIOEvent('output', 'file_download_failed', { recordId, sObjectName, field, error: serializeError(error) }));
    }

    public fileDocumentMapped(documentId: string, newDocumentId: string, versionId: string) {
        this.onOutput(this.buildIOEvent('output', 'file_document_mapped', { documentId, newDocumentId, versionId }));
    }

    public fileDocumentUnavailable(documentId: string, versionId: string) {
        this.onOutput(this.buildIOEvent('output', 'file_document_unavailable', { documentId, versionId }));
    }

    public runningApexScript(phase: string, filePath: string, index: number, total: number) {
        this.onOutput(this.buildIOEvent('output', 'running_apex_script', { phase, filePath, index, total }));
    }

    public apexScriptDone(phase: string, filePath: string) {
        this.onOutput(this.buildIOEvent('output', 'apex_script_done', { phase, filePath }));
    }

    /**
     * `failure` is the one-line reason the run reports; `result` is the whole
     * Tooling API payload, which is where the stack trace of a script that threw
     * lives.
     */
    public apexScriptFailed(phase: string, filePath: string, failure: string, result: any) {
        this.onOutput(this.buildIOEvent('output', 'apex_script_failed', { phase, filePath, failure, result }));
    }

    /**
     * A before script failed: retry it (r), skip it (s), abort the migration (a) or
     * abort it and run the after scripts (ar - offered only with `hasAfterScripts`).
     * `ranScripts` are the before scripts that already ran, which is what tells the
     * user whether there is anything for the after scripts to undo.
     */
    public async askApexScriptAction(phase: string, filePath: string, failure: string, ranScripts: string[], hasAfterScripts: boolean): Promise<string> {
        return await this.onInput(this.buildIOEvent('input', 'apex_script_error', { phase, filePath, failure, ranScripts, hasAfterScripts }));
    }

    public apexScriptSkipped(phase: string, filePath: string) {
        this.onOutput(this.buildIOEvent('output', 'apex_script_skipped', { phase, filePath }));
    }

}

export default IO;
