import IOEvent from '../ioevent';

export interface UI {
    display(event: IOEvent): string;
    prompt(question: IOEvent): Promise<string>;
    /** Optionally block until the user acknowledges the final screen (e.g. a keypress). */
    awaitExit?(): Promise<void>;
    close(): void;
}

/**
 * Prompts a blank line does not answer: Enter on an empty line is ignored and the
 * prompt stays put. The confirmation is one - an accidental Enter must neither
 * start a migration nor throw away everything fetched for it.
 */
export function needsAnswer(question: IOEvent): boolean {
    return question.type === 'confirm_migration';
}
