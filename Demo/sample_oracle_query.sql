-- Example 1: Clean Oracle SQL query (paste into SQL Rule Generator -> Oracle SQL -> Parse SQL)
SELECT o.order_id, o.batch_id, o.item_id, o.amount, c.category, c.unit_limit
FROM orders o
LEFT JOIN item_catalog c
  ON TRIM(LOWER(o.item_id)) = TRIM(LOWER(c.item_id));

-- Example 2: Query with unsupported constructs (surfaces OR + WHERE parser warnings)
-- SELECT o.order_id, c.unit_limit
-- FROM orders o
-- INNER JOIN item_catalog c
--   ON o.item_id = c.item_id OR o.batch_id = c.category
-- WHERE o.amount > 100;
