/**
 * Citation rows on PostgreSQL: written for an answer (with the id an answer names them by when it was drafted first),
 * and read back to populate the citation references of message rows.
 */
import type { Tx as PgKernelTx } from '../../db';
import { newObjectId, oidOf, oidsOf } from '../pg-util';
import { stripNul } from '../strip-nul';
import { SQL } from './pg-sql';
import {
  citationDto,
  storedCitationMetadata,
  type CitationSqlRow,
  type MessageSqlRow,
} from './pg-rows';
import type { CitationDto, NewCitation } from './types';

/** The citation documents a set of rows cites, by id; an id with no row reads as missing. */
export async function citationDocs(
  k: PgKernelTx,
  ids: string[],
): Promise<Map<string, CitationDto | undefined>> {
  const out = new Map<string, CitationDto | undefined>();
  const want = oidsOf(ids);
  if (!want.length) return out;
  const { rows } = await k.query<CitationSqlRow>(
    SQL(`/* pipeshub:conversation.citations_for_messages */ SELECT @{C} FROM conversation.citations c
      WHERE c.org_id = $1 AND c.id = ANY($2::text[])`),
    [k.orgId, want],
  );
  for (const r of rows) out.set(r.id, citationDto(r, false));
  return out;
}

/** The citation ids message rows carry. */
export const citationIdsOf = (
  rows: Array<Pick<MessageSqlRow, 'citations'>>,
): string[] =>
  rows.flatMap((r) =>
    r.citations.map((c) =>
      typeof c.citationId === 'string' ? c.citationId : '',
    ),
  );

/**
 * A citation with its id and the defaults the document schema gives it, not yet written (no timestamps yet, as a new
 * document has none until it is saved).
 */
export function draftCitation(raw: NewCitation): CitationDto {
  return {
    content: raw.content,
    chunkIndex: raw.chunkIndex,
    metadata: storedCitationMetadata(raw),
    citationType: raw.citationType,
    _id: newObjectId(),
  };
}

/**
 * One citation row, in the org the unit runs as (the `orgId` inside its metadata is data from the answering service
 * and is kept as given), under `id` when the answer already names it by one.
 */
export async function insertCitation(
  k: PgKernelTx,
  raw: NewCitation,
  id?: string,
): Promise<CitationDto> {
  const c = stripNul(raw, 'conversation', 'citation');
  const metadata = storedCitationMetadata(c);
  const { rows } = await k.query<CitationSqlRow>(
    SQL(`/* pipeshub:conversation.create_citation */ INSERT INTO conversation.citations AS c
      (org_id, id, content, chunk_index, citation_type, record_id, record_name, metadata, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $9) RETURNING @{C}`),
    [
      k.orgId,
      (id !== undefined ? oidOf(id) : undefined) ?? newObjectId(),
      c.content,
      c.chunkIndex,
      c.citationType,
      String(metadata.recordId),
      typeof metadata.recordName === 'string' ? metadata.recordName : null,
      JSON.stringify(metadata),
      new Date(),
    ],
  );
  return citationDto(rows[0] as CitationSqlRow, true);
}
