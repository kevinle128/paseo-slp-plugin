# Lead writes the plan, a cross-provider Peer reviews it

- Status: Accepted
- Date: 2026-12-04
- Decided by: Human
- Source: Human instructions of 2026-12-04, quoted below
- Supersedes: none

## Context

Policy let the Peer choose the implementation and kept Lead plans provisional.
Native subagents were banned for every seat, and a design-question Peer
disposition filled the design gap. The Human wanted the whole plan written and checked
before any code: «lead thì sẽ phụ trách công việc là lên plan dựa trên yêu cầu
của supervisor. Lên plan có nghĩa là lên toàn bộ plan, chứ không phải là tùy ý
để cho kia đưa ra giải pháp. Sử dụng Ak Plan.»

## Decision

- The Lead writes the full plan with `ak-plan --tdd`. The Lead passes no mode
  flag; the skill picks the mode and the Lead records mode and reason at the
  top of `plan.md` («tôi nghĩ là ở bược plan dùng jev để chọn mode cho plan
  được không ? vì plan có rất nhiều mode» → «a»; «OK»).
- A Peer on another provider reviews the plan as PlanReviewer and runs
  `ak-plan red-team`: «không, giờ tôi cần PlanReviewer chạy đúng read-team của
  plan là được». Cross-provider reviewers judge the plan against the goal and
  must not trust it: «Cross-provider phải đánh giá plan dựa trên mục tiêu và
  giải pháp mà plan đưa ra. Không được phép tin plan.»
- Agreement is enough: «Sau khi reviewer và lead đồng ý về plan, thì mới bắt
  đầu đẩy cho peer để implement.» Only a disagreement goes to the Human, through
  the Supervisor: «chỉ khi nào lead và reviewer không đồng thuận với nhau thì
  lúc đấy mới cần hỏi tôi».
- A plan agreed by Lead and PlanReviewer is the source for the mechanisms it
  contains («1. Ok»).
- The design-question Peer disposition is removed; the Scout only gathers facts.
- The ban on native subagents is removed for every seat, Peers included: «kể
  cả là peer», «bỏ cấm dùng sub-agent». A native subagent acts for the calling
  seat inside its write scope; only Paseo seats give work to another seat.
- The word budget of the policy files: the new text was compacted first
  («Review các file policy xem có rút gọn được không?»), then the total ceiling
  was raised by what was still missing («3. nâng»).

## Consequences

Every work item has a plan and a PlanReviewer before the Engineer starts, which
costs one more Peer seat and one review round. Small work gets the same flow,
with the fast mode picked by the skill. The Lead's own writes beyond plan files
still need the direct Lead write grant. Blocking the Lead from writing code is
postponed: watch the behaviour first («Phải theo dõi hành vi xem là lead có
làm việc đấy không đã.»). Revisit the budget ceiling at the next compaction.
