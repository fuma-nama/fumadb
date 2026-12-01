---
packages:
  npm:fumadb: patch
---

Fixed conditional writes in Prisma's returning fallback, soft foreign-key cascades, and Convex transactions. Redeploy your Convex handler before using the updated client for transactions.
