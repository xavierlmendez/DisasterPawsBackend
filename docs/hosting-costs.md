# What it costs to host

An estimate of what DisasterPaws costs to run in three places: Vercel, AWS, and a server at
home. The product is idle most of the year and busy for about three weeks, so each option gets
two numbers, a quiet month and a disaster month, and a year made of eleven of the first and one
of the second. Prices were read on 2026-12-02; the table at the end says where each one came
from and how far to trust it. This is an estimate to choose with, not a quote.

## Result

| | Quiet month | Disaster month | A year |
|---|---|---|---|
| **Vercel** (Pro plan, Neon for the database) | $20 | about $40 | about $260 |
| **AWS** (Lambda, Aurora Serverless v2, S3) | about $0.04 | about $34 | about $35 |
| **At home** (a rack server drawing 100 W) | about $12 | about $12 | about $140 |

Sending the introductions costs the same wherever the app runs and is not in the table: about
$0.40 a disaster month by email, about $40 by text message.

What the numbers say:

- In a disaster month the three are close. The difference is the other eleven months.
- AWS is cheapest only because every part of it can sleep. If the database is not set to
  pause, AWS costs about $44 more every month and becomes the most expensive of the three.
- At home, the cost is electricity all year whether or not anything happens. A small 10 W
  computer in place of the rack server would bring it to about $14 a year.
- By text message, the introductions cost more than the servers.

## What the numbers leave out

- **Vercel:** the free Hobby plan would make quiet months $0, but it is limited to personal,
  non-commercial use, and a project that passes a Hobby limit is cut off for 30 days. That is
  the wrong failure for a disaster month, so the estimate uses Pro.
- **AWS:** the time to wire the parts together, and a first request after a long sleep that
  can take 15 to 30 seconds while the database wakes.
- **At home:** the hardware (already owned), a domain name, the home connection's upload
  speed, and the fact that the server sits in the same weather as its users. A power or
  internet outage at home takes the service down during the event it exists for.

## Assumptions

Sized from one event like the January 2025 Eaton Fire, where one shelter took in about 1,000
animals in three weeks.

| | Quiet month | Disaster month |
|---|---|---|
| Reports filed | 20 | 5,000 |
| Page views | 2,000 | 500,000 |
| API requests | 5,000 | 3,000,000 |
| Work per request | 0.2 s at 512 MB, 0.05 s of processor time | same |
| Photos stored | 1 GB | 10 GB (one 2 MB photo per report) |
| Database size | 0.1 GB | 1 GB |
| Data sent out | 1 GB | 100 GB |
| Hours the database is awake | 0 | 504 (21 days) |
| Introductions sent | 0 | 4,000 messages |

The database is priced at its smallest awake size for all 504 hours: 0.25 compute units on
Neon (assumed; not stated on the pages read) and 0.5 capacity units on Aurora.

## Working

**Vercel, quiet month:** Pro seat $20.00 + 1 GB of photos × $0.023 = **$20.02**. Neon's free
plan covers the database.

**Vercel, disaster month:** Pro seat $20.00 + function calls (3M − 1M included) × $0.60 per
million = $1.20 + processor time (41.7 h − 4 h included) × $0.128 = $4.82 + photos 10 GB ×
$0.023 = $0.23 + Neon (0.25 × 504 h × $0.106 = $13.36, plus 1 GB × $0.35) = $13.71. Total
**$39.96**. Memory time (83 GB-hours) and data sent (100 GB) are inside what Pro includes. The
Pro plan also carries a $20 usage credit; if it applies to these overages the month is about
$34.

**AWS, quiet month:** API Gateway 5,000 requests × $1.00 per million = $0.005 + database
storage 0.1 GB × $0.10 = $0.01 + photos 1 GB × $0.023 = $0.02. Lambda is inside its free
allowance and the database is paused. Total **$0.04**.

**AWS, disaster month:** Lambda requests (3M − 1M free) × $0.20 per million = $0.40; its
compute, 300,000 GB-seconds, is inside the 400,000 free. API Gateway 3M × $1.00 per million =
$3.00. Aurora 0.5 × 504 h × $0.12 = $30.24, plus 1 GB × $0.10. S3: 10 GB × $0.023 + 5,000
uploads × $0.005 per thousand + 500,000 downloads × $0.0004 per thousand = $0.46. Data sent,
100 GB, is inside the free 100 GB. Total **$34.20**.

**At home:** 100 W × 730 h = 73 kWh × $0.1591 = **$11.61** a month, every month. At the 55 W a
lab measured for this model of server with a minimal build it is $6.39; a home build draws
more, and 100 W is an assumption, not a measurement.

**Messages:** email 4,000 × $0.10 per thousand = $0.40. Text messages 4,000 × about $0.010 =
about $40.

## Where each price came from

"Page" means read on the vendor's own page on 2026-12-02. "Example" means the vendor's page
showed it only inside a worked example. "Third party" means it was not found on the vendor's
page and comes from another site; check these before relying on them.

| Price | Value | Source | Strength |
|---|---|---|---|
| Vercel Pro seat | $20 a month | <https://vercel.com/pricing> | Page |
| Vercel function calls | 1M included, then $0.60 per million | <https://vercel.com/pricing> | Page |
| Vercel processor time | 4 h included, then from $0.128 an hour | <https://vercel.com/pricing> | Page |
| Vercel data sent | 1 TB included on Pro | <https://vercel.com/pricing> | Page |
| Vercel Hobby limits and 30-day cut-off | see page | <https://vercel.com/docs/plans/hobby> | Page |
| Vercel Hobby is non-commercial only | rule | <https://vercel.com/terms> | Third party (search result) |
| Vercel Blob storage | $0.023 per GB-month | <https://vercel.com/docs/vercel-blob/usage-and-pricing> | Example |
| Postgres on Vercel is a Marketplace integration | Neon and others | <https://vercel.com/docs/postgres> | Page |
| Neon free plan | 1 GB a project, 100 compute-hours, sleeps after 5 minutes | <https://neon.com/pricing> | Page |
| Neon Launch plan | $0.106 per compute-hour, $0.35 per GB-month | <https://neon.com/pricing> | Page |
| Lambda | $0.20 per million requests, $0.0000166667 per GB-second; 1M requests and 400,000 GB-seconds free each month | <https://aws.amazon.com/lambda/pricing/> | Page |
| API Gateway HTTP API | $1.00 per million | <https://aws.amazon.com/api-gateway/pricing/> | Example |
| Aurora Serverless v2 | $0.12 per capacity-unit-hour, $0.10 per GB-month | <https://aws.amazon.com/rds/aurora/pricing/> | Example |
| Aurora pauses at zero when idle; storage still charged; about 15 s to wake | rule | <https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html> | Page |
| S3 downloads | $0.0004 per thousand | <https://aws.amazon.com/s3/pricing/> | Page |
| S3 storage and uploads | $0.023 per GB-month, $0.005 per thousand | <https://upstash.com/blog/aws-s3-pricing-explained-2026> | Third party |
| AWS data sent out | first 100 GB a month free | <https://aws.amazon.com/s3/pricing/> | Page |
| SES email | $0.10 per thousand | <https://aws.amazon.com/ses/pricing/> | Page |
| Text message to a US number | about $0.007 plus about $0.003 carrier fee | <https://knock.app/sms-api-benchmarks/amazon-sns> | Third party |
| Texas residential electricity, September 2026 | 15.91 cents per kWh (preliminary) | <https://www.eia.gov/electricity/monthly/epm_table_grapher.php?t=epmt_5_6_a> | Page |
| Rack server idle power | 54–56 W in a minimal lab build | <https://open.spec.org/power_ssj2008/results/res2012q2/power_ssj2008-20120320-00444.html> | Third party (search result) |
| Small computer idle power | about 7–12 W | <https://servethehome.com/fanless-intel-n100-firewall-and-virtualization-appliance-review/4> | Third party (search result) |

Not found on any page read: the price of a domain name, and whether Cloudflare's tunnel
service is free. Neither is in the estimate.

## Not decided

Where DisasterPaws will run. This document compares; the choice, when made, gets its own
decision record.
