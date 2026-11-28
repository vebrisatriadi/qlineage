export const columnExample = `WITH priced_orders AS (
  SELECT o.order_id, o.amount - o.discount AS net_amount
  FROM sales.orders AS o
)
SELECT p.order_id, p.net_amount AS net_revenue
FROM priced_orders AS p;`;

export const cteExample = `WITH paid_orders AS (
  SELECT customer_id, amount
  FROM sales.orders
  WHERE status = 'paid'
),
customer_totals AS (
  SELECT customer_id, SUM(amount) AS total_paid
  FROM paid_orders
  GROUP BY customer_id
)
SELECT customer_id, total_paid
FROM customer_totals;`;

export const subqueryExample = `SELECT totals.customer_id, totals.total_paid
FROM (
  SELECT customer_id, SUM(amount) AS total_paid
  FROM sales.orders
  WHERE status = 'paid'
  GROUP BY customer_id
) AS totals;`;

export const recursiveExample = `WITH RECURSIVE team AS (
  SELECT id, manager_id
  FROM employees
  WHERE manager_id IS NULL
  UNION ALL
  SELECT e.id, e.manager_id
  FROM employees AS e
  JOIN team AS t ON e.manager_id = t.id
)
SELECT id, manager_id
FROM team;`;

export const joinExample = `SELECT o.order_id, r.refund_amount
FROM sales.orders AS o
LEFT JOIN sales.refunds AS r
  ON o.order_id = r.order_id;`;

export const dbtExample = `WITH orders AS (
  SELECT id, customer_id, amount
  FROM {{ source('raw_sales', 'orders') }}
)
SELECT o.id AS order_id, c.segment, o.amount
FROM orders AS o
LEFT JOIN {{ ref('dim_customers') }} AS c
  ON o.customer_id = c.customer_id;`;

export const baselineExample = `SELECT o.order_id, o.amount AS net_revenue
FROM sales.orders AS o
LEFT JOIN sales.refunds AS r
  ON o.order_id = r.order_id
WHERE o.status = 'paid';`;

export const revisionExample = `SELECT o.order_id,
       o.amount - COALESCE(r.refund_amount, 0) AS net_revenue
FROM sales.orders AS o
INNER JOIN sales.refunds AS r
  ON o.order_id = r.order_id
WHERE o.status IN ('paid', 'settled');`;

export const ambiguityExample = `SELECT o.amount - r.refund_amount AS net_revenue
FROM sales.orders AS o
JOIN sales.refunds AS r ON r.order_id = o.order_id;`;
