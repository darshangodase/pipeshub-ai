import { Schema } from 'mongoose';
import type { SessionFields } from '../../../libs/repositories/conversation/scope';
import type { ExtensionFields } from '../../../libs/repositories/extension-fields';
import type { ShareRowsWriter } from '../../../libs/repositories/conversation/share-rows';

/** Adds fields and indexes to a schema before its model is compiled. */
export interface SchemaExtensions {
  chatSession(schema: Schema): void;
  chatSessionMessage(schema: Schema): void;
  project(schema: Schema): void;
  /** Session fields the edition adds that a list row leaves out unless the edition's own views show them. */
  readonly editionSessionFields: readonly string[];
  /** The fields `chatSession` and `chatSessionMessage` add, for a store that keeps them in a row's `ext`. */
  readonly extensionFields: ExtensionFields;
  /** Where a build that keeps share rows of its own writes them on PostgreSQL; absent: the shared member table. */
  readonly shareRowsWriter?: ShareRowsWriter;
}

export const noSchemaExtensions: SchemaExtensions = {
  chatSession: () => undefined,
  chatSessionMessage: () => undefined,
  project: () => undefined,
  editionSessionFields: [],
  extensionFields: { session: {}, message: {}, project: {} },
};

/** The fields a list reads that keep a row as the default edition stores it. */
export const defaultListSelect = (
  extensions: SchemaExtensions,
): SessionFields => ({
  exclude: ['__v', ...extensions.editionSessionFields],
});
