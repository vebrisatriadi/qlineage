export const exampleSql = `WITH paid_orders AS (
  SELECT customer_id, SUM(amount) AS gross_revenue
  FROM sales.orders
  WHERE status = 'paid'
  GROUP BY customer_id
),
refunds_by_customer AS (
  SELECT customer_id, SUM(amount) AS refund_total
  FROM sales.refunds
  GROUP BY customer_id
)
SELECT
  o.customer_id,
  o.gross_revenue - COALESCE(r.refund_total, 0) AS net_revenue
FROM paid_orders AS o
LEFT JOIN refunds_by_customer AS r ON o.customer_id = r.customer_id;`;
