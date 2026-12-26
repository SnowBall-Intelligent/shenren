-- Run on a freshly migrated backup before admitting any new writes.
-- Original links are evidence from the old order, not maintained on edit.
WITH ordered AS (
    SELECT id, person_id, pinned, published_at, display_rank,
           place_after_id AS old_previous, place_before_id AS old_next,
           LAG(id) OVER (PARTITION BY pinned ORDER BY display_rank, id) AS new_previous,
           LEAD(id) OVER (PARTITION BY pinned ORDER BY display_rank, id) AS new_next
      FROM quotes
     WHERE status = 'approved'
)
SELECT id, person_id, pinned, published_at, display_rank, old_previous, old_next,
       new_previous, new_next,
       CASE WHEN COALESCE(old_previous, '') <> COALESCE(new_previous, '')
              OR COALESCE(old_next, '') <> COALESCE(new_next, '')
            THEN 'review' ELSE 'unchanged' END AS order_check
  FROM ordered
 ORDER BY pinned DESC, display_rank, id;
