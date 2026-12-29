-- The size of a stored part, kept by PostgreSQL. The service reserves memory by it before it loads the part, and the storage
-- limits count it. A removed part has none.
ALTER TABLE deck_part ADD COLUMN body_bytes integer GENERATED ALWAYS AS (octet_length(body::text)) STORED;
