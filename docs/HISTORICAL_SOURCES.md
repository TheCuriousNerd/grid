# Earlier Grid source snapshots

The [historical notice](../licensing/README.md#earlier-versions-in-git)
explains when these terms apply. This index identifies source snapshots.
It grants no rights by itself.

## Finding a version

The index covers the Git trees at the commits below and at every parent
reachable from them, following both sides of merges. The commit IDs are
fixed. Branch names and pull request numbers are provided for orientation.
A later push to the same branch or pull request does not expand the set.

These 33 commits identify the combined history of `main` and 454 pull
requests, including unmerged work. The other pull request heads already
occur in that history. There are 3,109 commit IDs and 1,343 distinct trees.
A tree can appear under multiple commit IDs. GitHub-generated merge previews,
separate branch work and other commits outside this ancestry are excluded.

In a repository with the relevant objects, compare your commit with a
listed commit using `git merge-base --is-ancestor <your-commit> <listed-commit>`.
An exit status of 0 for any row indicates inclusion. A missing object or
incomplete history can prevent a reliable answer. Check individual files
under the [file map](../licensing/map.json) and the historical notice.

| Grid reference | Commit |
| --- | --- |
| main | `9d940cde5bf421d64225a4ced6898130bb680ff7` |
| PR 2 | `ff2c2adb24a8bb88e76cdff4d2c7b1047a57a43d` |
| PR 17 | `e06ca006d47f04ab2d5b8ac158e2d819484e1094` |
| PR 135 | `ee50403949b21e654beb8ef79784011a5caa1e37` |
| PR 139 | `783ef9fd8941da90b28647f01c6be10444303dbe` |
| PR 140 | `da70613d3f6a939fd9bbafa1b30a17febf6d42de` |
| PR 200 | `58c73a5df9bc28b35f65d7227e31198d4cfde3f3` |
| PR 260 | `17ad5e4c54bec71e4be3c389007655b74030fe1d` |
| PR 267 | `2792235ea969f2147cca47f178796e956f59fda9` |
| PR 268 | `86120b9c5135a2dea743c4388206f6941bc1fec1` |
| PR 269 | `6fb07225e0f1665c67a4f48187c10ed93ae8b7b3` |
| PR 270 | `11f25cb6a6b289fb4ba14e34a18729c8fddb901b` |
| PR 271 | `c53e5577155c5c8c83c002628d266c2c9a144f84` |
| PR 273 | `abe02b65bfdde9436cc4c21984112186c898e39a` |
| PR 274 | `cef7a26c1a0449f60d1493fa12930530c895c3ba` |
| PR 275 | `5b01bb793b3b81074dab28a58627ba07b4d6a64f` |
| PR 276 | `2ba5bb0b71f81b61c03f9b486c07f71cdc9a60f9` |
| PR 277 | `3ee8f38f7973c381bb7f467e32168c8be13d86a8` |
| PR 278 | `d1dc1761b680d79d47f56f0e8c25d12b58b7669b` |
| PR 279 | `d0f45561a137799810f7283f9dffd57c259f4f02` |
| PR 280 | `c5b77bd95b4d7184118b5d84125d34c90257f3d9` |
| PR 281 | `3321b18398fdb8852e298784ca75779ab4eab7b7` |
| PR 282 | `4baa8da1496037eb8af0cac298e1f9628271d78b` |
| PR 283 | `40ca8f7015b23c7ece5fbdd989643490258a48c0` |
| PR 284 | `5989481f16c6ec36a0f55e57407b7d2969ca87c0` |
| PR 287 | `858d261f4e32de01999add68574022ccd6ad288a` |
| PR 288 | `4997913c55444c9913425a11f60e82367e678abf` |
| PR 289 | `6dcccbfe4bc612baec49676fbba361552ed58281` |
| PR 318 | `ec3bdba44556b4f000ddd736fca3a094655f19e4` |
| PR 445 | `59c140047407c72233c02ec419120ce8fcc8db02` |
| PR 458 | `7f4d1a70abe2a293f9579b90fd50d8b18957f93a` |
| PR 459 | `af2bd7ac07a0cfee43e24999782114f837c92204` |
| PR 471 | `7440448c33347af1dc86e347d0b19c52f39ff4dc` |
