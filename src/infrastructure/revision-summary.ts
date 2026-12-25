// Also used by the migration to backfill revisions made before summaries.
export const summarizeRevisions = `
  UPDATE revisions SET summary = (
    SELECT json_object('created', count(*) FILTER (WHERE kind = 'created'),
                       'modified', count(*) FILTER (WHERE kind = 'modified'),
                       'deleted', count(*) FILTER (WHERE kind = 'deleted'))
    FROM revision_changes WHERE version = revisions.id
  )`;
