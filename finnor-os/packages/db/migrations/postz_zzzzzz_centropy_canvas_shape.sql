ALTER TABLE finnor_os.centropy_canvas_preferences
  DROP CONSTRAINT centropy_canvas_preferences_layout_check,
  ADD CONSTRAINT centropy_canvas_preferences_layout_check CHECK (
    CASE
      WHEN jsonb_typeof(layout) = 'object'
        AND layout->>'mode' = 'document'
        AND jsonb_typeof(layout->'blockIds') = 'array'
      THEN jsonb_array_length(layout->'blockIds') <= 100 AND octet_length(layout::text) <= 32768
      ELSE FALSE
    END
  ) NOT VALID;

WITH repairs AS (
  SELECT tenant_id, owner_employee_id, thread_id, jsonb_build_object(
    'mode', 'document',
    'blockIds', COALESCE(layout->'blockIds', '[]'::jsonb)
  ) AS layout
  FROM finnor_os.centropy_canvas_preferences
  WHERE ((layout->>'mode' = 'document') AND jsonb_typeof(layout->'blockIds') = 'array') IS NOT TRUE
), bounded AS (
  SELECT tenant_id, owner_employee_id, thread_id,
    CASE WHEN octet_length(layout::text) <= 32768 THEN layout
      ELSE '{"mode":"document","blockIds":[]}'::jsonb END AS layout
  FROM repairs
)
UPDATE finnor_os.centropy_canvas_preferences AS preferences
SET layout = bounded.layout,
    selected_block_id = CASE
      WHEN (bounded.layout->'blockIds') ? preferences.selected_block_id THEN preferences.selected_block_id
      ELSE NULL
    END
FROM bounded
WHERE (preferences.tenant_id, preferences.owner_employee_id, preferences.thread_id)
    = (bounded.tenant_id, bounded.owner_employee_id, bounded.thread_id);

ALTER TABLE finnor_os.centropy_canvas_preferences
  VALIDATE CONSTRAINT centropy_canvas_preferences_layout_check;
