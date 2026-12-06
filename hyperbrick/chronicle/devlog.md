# HYPERBRICK — Engineering Journal

## 2026-12-06 | v0.4.0 — From flags to fields

Our microvoxel farming sandbox has crossed an important milestone: 1,903,699 editable wheat plants, containing 140,867,843 occupied wheat cells, in a 204.8-meter world. The full logical occupied volume exceeds 47 billion cells, mostly terrain. These are not simultaneously simulated rigid bodies.

The visual reconstruction replaces primitive crop silhouettes with stems, leaves and segmented grain heads, and introduces detailed destructible machinery, branching birches and timber structures. The tractor alone contains 205,948 occupied 25 mm cells.

### Engineering results

A paired 1,800-cut workload starting with 5,217,813 settled material units reduced measured main CPU phase p95 from 39.87 ms to 13.21 ms. Final saves matched byte for byte. These timings exclude rendering and do not establish gameplay FPS.

### What's next

Improve distant scenery, crop variation, debris silhouettes and frame-time tails. Qualify end-to-end performance on physical hardware. Preserve existing saves and publish incremental verified builds.

[Play the current build](https://hyperbrick-architecture.trentster222.chatgpt.site)

## 2026-12-06 | Operation Living World — The first harvest contract

The next milestone is a playable loop: harvest, collect, deliver, sell, upgrade. The wider vision is a persistent sandbox where the world itself becomes an engineering archive. The fictional setting, **The Last Plot**, is provisional; real developer history stays separate from fiction.

A preserved native capture archive supplied the historical Rust core interface. Its archive checksum and extracted source hashes match the original manifest. This is the frozen v0.2.0 capture, not the current v0.4.0 repository.

### Implementation checkpoint (not deployed)

The new isolated progression module has two introductory contracts, bounded procedural offers, an integer material economy, a wider cutter, and a free sandbox mode. It credits actual delivery-ledger changes and rejects stale or inconsistent transactions. A paired-save format binds the unchanged core save bytes to the progression state. The first automated pass passed 21 Node tests, including a separate 10,000-transaction accounting oracle. Engine integration and physical gameplay remain unverified.

The wider attachment and economy prices are provisional tuning choices. The visual attachment, current material catalogue, depot location, and real availability query must be connected to the current engine before release.

### Historical gallery: v0.4.0

![Actual v0.4.0 farm capture, resized for the journal](media/v040-farm-overview.webp)

![Actual v0.4.0 tractor capture, resized for the journal](media/v040-tractor-sunlit.webp)

The full engine captures were retained from the visual reconstruction release. These images are not screenshots of the new progression module.

The journal builder also passed six publication tests. Its historical images load only on the optional journal page. The four new JavaScript modules measure 16,631 raw bytes, 6,796 gzip bytes, and 5,825 Brotli bytes when compressed separately. These figures do not include the existing engine. Browser qualification was blocked by local navigation policy; current Site deployment and live gameplay integration are still outstanding.

---

# Operation Exodus: bringing the living field home

December 6, 2026

HYPERBRICK began on ChatGPT Sites. Version 0.4.0 already had the Rust canonical world, WebAssembly runtime, WebGPU renderer, persistent destruction and a reconstructed farm. This migration preserves that engine and its actual Git history.

## The recovered world

The recorded seed-1337 census contains 4,164,610 plant identities and 47,043,689,079 occupied canonical cells. Wheat accounts for 1,903,699 plants and 140,867,843 cells. Those are world contents, not simultaneously simulated cells or resident GPU allocations.

## A performance problem worth preserving

Large excavation brushes visibly stall. The first local four-edit trace changed hundreds of thousands of cells per edit and spent approximately 38 to 67 milliseconds in canonical mutation alone. Serialization was below one millisecond in that fresh-world trace. These are CPU measurements, not browser frame-rate claims.

The first candidate avoids botanical ownership queries for materials absent from the canonical plant catalogue and resolves contiguous edit-brick runs once. Fifty matched checkpoints retain identical reports and saved bytes. The matched large-brush median fell from 43.0 to 35.4 milliseconds in one local run. A remaining stall is still a remaining stall.

## What stays in the archive

The original Git history, shader and asset recipes, source snapshots, screenshots, native captures, failed experiments and measurement receipts survive. The original Sites publication remains intact. A playable v0.4.0 exhibit accompanies this chronicle.

## Fifteen years of making games

Trent describes HYPERBRICK as part of his fifteen-year journey through game development. His supplied editorial journal is now preserved alongside this entry. Further chronology will be added from authentic records. This entry does not reconstruct missing personal history.

## Next evidence

Large-hole interaction latency, loaded-world workloads, browser composition and sustained physical-GPU performance remain qualification work. The recovered Living World patch and its exact 57 acceptance criteria now have an explicit evidence ledger. Human playtests and performance targets remain open.

## Living World integration checkpoint

The supplied Living World patch and editorial journal have now been recovered. Their original files, all 57 acceptance criteria and frozen historical sources remain in the private repository. The historical Rust engine was not installed over the current engine.

The additive gameplay layer connects wheat contracts, material sales, a physical wider cutter and independent campaign and sandbox saves to the current canonical engine. The real-WASM integration test harvested and collected 125,513 units, completed the first contract, rejected duplicate sale credit and preserved damaged attachment cells through reload. Browser and sustained destructive-play qualification are separate gates.

The source editorial above remains an authentic historical checkpoint, including its earlier undeployed status. This migration entry records subsequent work without rewriting those claims.


## Measuring the big-hole hitch on the local GPU

Two matched 60-second traces used the production excavation handler, a fixed 1920 by 1080 view and the NVIDIA Blackwell WebGPU adapter on the RTX 5070 Ti machine. Both made 60 excavations and changed 25,058,687 cells. Saves matched byte for byte after aligning the wall-time-driven simulation clocks.

Removing a duplicate synchronous display rebuild reduced edit-handler p95 from 140.5 to 72.1 ms, edit-to-render completion p95 from 306.2 to 217.2 ms, and the worst sampled frame interval from 166.7 to 66.8 ms. This is one controlled A/B pair, not a general frame-rate guarantee. Completion latency remains too high, and the game has not qualified for sustained 60 or 120 FPS.

The current slice also includes portable paired saves, so exported worlds retain money, contracts, equipment and player pose. Potato, Standard and Overdrive select rendering budgets while preserving the same canonical world and material resolution. Their target frame rates remain goals.

---

# The ground rebuild still mattered

The first excavation optimization did not make performance good enough. Trent said so, and the measurements agree.

Profiling the next stage exposed repeated ground-cache work. Reusing immutable heights and sharing canonical layer evaluation reduced redundant generator calls. Uniform underground edit bricks now emit the exact same packed descriptor without expanding 512 temporary cells. Surface, partial and mixed-layer edits retain the general path.

The isolated 60-edit Node/WASM trace reduced ground-build median from 24.0 to 6.5 ms and p95 from 36.1 to 8.7 ms. Frozen v0.5.1 comparisons check 218 exact header/payload results, including deep layer boundaries and failed budgets.

The gain in the actual browser was smaller. A fresh matched 1080p pair reduced median edit-to-render latency from 105.5 to 92.6 ms and p95 from 155.6 to 142.5 ms. Worst latency was 199.1 versus 202.0 ms, so there is no worst-case win. Handler p95 also varied from 31.6 to 35.3 ms. Both runs performed the same 60 cuts, changed 25,058,687 cells, and produced identical saves after aligning their simulation clocks.

This is one pair, not a general guarantee. Loaded-world renderer completion remained around 52 FPS at the end of these traces. GPU trace and geometry costs, structure rebuild spikes and large-edit latency remain open work. Browser callback cadence is not completed GPU frame rate. The world keeps its canonical resolution and edits; performance acceptance remains incomplete.

---

# v0.5.1: doing less work for the same hole

The next excavation pass preserves every material cell and changes how the CPU visits and records them. Sphere rows reuse immutable edit bricks, unchanged generator values are reused, and support-column invalidation is staged once per brick run. Rejected transactions do not alter the support cache.

A separate comparison against the frozen published WASM passed 566 cases across both living-world generators, all four scenes, clipped spheres, material replacement, reload, rejection, harvest, excavated support, settlement and delivery. Fifty matched CPU checkpoints also preserve byte-identical reports and saves. Large-brush median CPU time fell from 35.4 to 18.6 ms in that trace.

## The visible effect

Fresh matched 60-second browser traces on the local NVIDIA WebGPU adapter performed the same 60 excavations and changed 25,058,687 cells. Their final canonical saves match exactly. Edit-handler p95 fell from 55.5 to 31.5 ms, edit-to-render p95 from 184.2 to 149.1 ms, and sampled frame-interval p99 from 33.3 to 16.9 ms.

These results compare the two fresh runs with each other. They are one A/B pair at fixed 1080p, not a general performance guarantee. Browser frame intervals are not completed GPU frame rate or display latency. Remaining worker completion and GPU costs still need attention; 60/120 FPS acceptance remains open.
