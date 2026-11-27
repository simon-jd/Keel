# Provenance

- Source: /home/postedism/Desktop/mini claude code/forge-runtime
- Copy date: 2026-11-26
- Destination module: holdfast/runner

Each sha256 is the source file before rename. Renames applied after the copy:
module github.com/JDinSeattle/forge-runtime to holdfast/runner;
proto package and error domain forge.runner to holdfast.runner;
container name prefix forge- to hf-;
trusted test mount /forge-tests to /holdfast-tests;
command directory cmd/forge-runner to cmd/holdfast-runner.
Makefile generate and check-generated were trimmed to the proto steps, and make tools was added.
.gitignore keeps forge-runtime's rules and adds *.db* and /benchmarks/results/.
Proto Go sources are regenerated with libprotoc 36.1 after the package rename.
cmd/forge-runner/export-fixtures.go, scripts/faults/application, scripts/faults/sigterm,
audit-*.py, test_audit_*.py and __pycache__ were not copied.

| destination | source_sha256 | source |
| --- | --- | --- |
| `.gitignore` | `047df9d07af6fd9010ba0f69bfc27eeeabe7534e86e618d37f65b15f9205e54a` | `/home/postedism/Desktop/mini claude code/forge-runtime/.gitignore` |
| `Makefile` | `ea5521d538f41db042d4ba6a97caa2a18a1d7436a3677224176aaeee8253661e` | `/home/postedism/Desktop/mini claude code/forge-runtime/Makefile` |
| `cmd/holdfast-runner/README.md` | `7588826336f5dbe701b6be082ccc2e305a48f08ffc3a3e54ec6a659a106d912e` | `/home/postedism/Desktop/mini claude code/forge-runtime/cmd/forge-runner/README.md` |
| `cmd/holdfast-runner/configure-local.py` | `e38d12e2822b0b5941d7fce38ff2c8ad93d927a4de78421193187e65770450eb` | `/home/postedism/Desktop/mini claude code/forge-runtime/cmd/forge-runner/configure-local.py` |
| `cmd/holdfast-runner/faults.go` | `be8526cda77a9708c8e11c5c0be77041ac4eeecbb7e19c5e373cead5fd89402a` | `/home/postedism/Desktop/mini claude code/forge-runtime/cmd/forge-runner/faults.go` |
| `cmd/holdfast-runner/faults_test.go` | `fd99f75e2d634c0e890e055806814cf6b44e01771a6c14f2a31258d221e401a2` | `/home/postedism/Desktop/mini claude code/forge-runtime/cmd/forge-runner/faults_test.go` |
| `cmd/holdfast-runner/main.go` | `7c10b66c31e15244e261cb72ca5a0c2ce4b95275bc0466493e29471fcf03af1b` | `/home/postedism/Desktop/mini claude code/forge-runtime/cmd/forge-runner/main.go` |
| `cmd/holdfast-runner/start-local.sh` | `1c2f910e5bdd163fb55c4f9750ee50a223f1fde953ecc288dc21ceba42a1cc91` | `/home/postedism/Desktop/mini claude code/forge-runtime/cmd/forge-runner/start-local.sh` |
| `cmd/holdfast-runner/test_configure_local.py` | `187debf384f36b84989845b0ac348cfea1e9ec3e8701147ca58f2fed33eb71c1` | `/home/postedism/Desktop/mini claude code/forge-runtime/cmd/forge-runner/test_configure_local.py` |
| `go.mod` | `61a96a6dbfdc546edcc7abab472adc49313db486443c47f2272ad75cdae21682` | `/home/postedism/Desktop/mini claude code/forge-runtime/go.mod` |
| `go.sum` | `fb95568a8246ed4b2759494d6384e27a57e330b722154046b8160357ed1c7718` | `/home/postedism/Desktop/mini claude code/forge-runtime/go.sum` |
| `internal/artifact/deadline.go` | `23f537aa0d41297a71936cc10109b9ab71e77c81c7654880b22048fd68fe4df3` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/deadline.go` |
| `internal/artifact/deadline_test.go` | `79a7c203450036ab77f74ff5fefac86d93d24884abfb3845691c24f9506b3fc8` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/deadline_test.go` |
| `internal/artifact/journals.go` | `26d3fa7096f37ba6beb9062ba88a6fee709db92e6ed6c98c481c1e5e8eedddb4` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/journals.go` |
| `internal/artifact/journals_test.go` | `0d6548aa3a822e300d241cca443b077036d1ad4ed20a9e014a0d9a944984555d` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/journals_test.go` |
| `internal/artifact/local.go` | `47924f9e6793b6c65e90b5430c60fe80c28a4bf73cf79acda1928169bc4b671f` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/local.go` |
| `internal/artifact/local_test.go` | `fe3930c1f267160fbb3636f09fbd92e497dc318d0e91fad7baca7ea1ef77a9c1` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/local_test.go` |
| `internal/artifact/retention.go` | `45f3a12762a23a8b7134c3c168b47d2e92cc14b91411034dde9808c953c424fe` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/retention.go` |
| `internal/artifact/retention_test.go` | `92e55e3453a26caeb2d842e8979b92eecc405df0a5b3d6fe40b1eb79e49843be` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/artifact/retention_test.go` |
| `internal/dependency/context.go` | `3a98133165102cc963b816d204ad74f10725d1d781a6668185b8792296f4bd94` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/dependency/context.go` |
| `internal/dependency/context_test.go` | `36abf86a30337d55c1ae5dc453cba067fda2ea4756d4cc871be2684535748dae` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/dependency/context_test.go` |
| `internal/dependency/transaction.go` | `e9ea80b104f471fb8537a29d2e27a19cadd0859f544deefa1bee6a88826a4f3d` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/dependency/transaction.go` |
| `internal/dependency/transaction_test.go` | `b9ae2ad49daa061af30fff87b1c6a730ee9e836db227008ea272321598a24ace` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/dependency/transaction_test.go` |
| `internal/domain/canonical.go` | `bbe1014f42f02a889acf1db9e6f2dc1d63fdd9a05e56c94cce35637ed0e5bc7e` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/domain/canonical.go` |
| `internal/domain/canonical_test.go` | `9e0adca57bb4bfbc0271881e25c1f87f5927c1e3ebde598dfa0c7164de07b795` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/domain/canonical_test.go` |
| `internal/domain/types.go` | `f091ec60364874771349154d2148d108fde3a56fc3967ba783553681fa9bbf44` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/domain/types.go` |
| `internal/domain/types_test.go` | `100c6ffec018bb084ff6c47b2c71be50a3d6d1d212ef368baf626623c9199035` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/domain/types_test.go` |
| `internal/runner/cleanup_grant_test.go` | `79236d76812bb4d92f4d6fa75df6affc5c293c05f4de7735080a20e79202b0fd` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/cleanup_grant_test.go` |
| `internal/runner/engine.go` | `0075fb5540cf700dea321910b807b241e99e1fc33118f832cf757cad33b733c4` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/engine.go` |
| `internal/runner/engine_test.go` | `528e47755c2d3d037e914f3528e63c9d59181300edef2106801b83601c4e247a` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/engine_test.go` |
| `internal/runner/files.go` | `dc582d1f54c21238cefce34fcd6f1aafddeb02d5938018b02fdef85c2b8d43fb` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/files.go` |
| `internal/runner/grant.go` | `df8e491e086402275f1e0a5bedcdcf9b20cff51c36f42ec0318a0dc9e4f3dd47` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/grant.go` |
| `internal/runner/initialization.go` | `ce87fe2578b224e9bfe33c7df42ddb7e56a26066d95aae9505623f5055b83a19` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/initialization.go` |
| `internal/runner/initialization_test.go` | `2d383af19c09724211b7a7dab0460b662c407502feba6e4a03ae2eee83de6f4f` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/initialization_test.go` |
| `internal/runner/journal.go` | `559ff6d2b65b63b670e0d27736f8f203a5a09fde3004a4d48bbc3a516610f97f` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/journal.go` |
| `internal/runner/journal_identity_test.go` | `2158bca6f9d2eb81d982ec40fcf175562ae33ec76d86e593f523d2c6de46e6d9` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/journal_identity_test.go` |
| `internal/runner/lock_linux.go` | `2f4a81777e2756668ce62c2f0004c7061a003359be155cccce58eba4692a2adc` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/lock_linux.go` |
| `internal/runner/log_capture.go` | `3b7c93353804d757d5bece4531363045c521a5f9c52f561b45214f574d1cfdcc` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/log_capture.go` |
| `internal/runner/log_capture_test.go` | `a841bcb784b407e197be8aa27d65a6e1677fac71c28a238c7a91a2fe1b49ee8c` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/log_capture_test.go` |
| `internal/runner/log_journal.go` | `3f678a651d6f3df043a3e4711d5ab202a2eba3d7f3857658efb3e81ba855c148` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/log_journal.go` |
| `internal/runner/log_publication.go` | `81e9f4cbd72970bd7dc22b7b0879ae709c91df4c3436b765bd3e549930e38ef0` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/log_publication.go` |
| `internal/runner/logs_backend_integration_test.go` | `77caa6e947482e0b2f1e5c160b4188aac7625ad8d597d6c186e097452ae22a2b` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/logs_backend_integration_test.go` |
| `internal/runner/shutdown_test.go` | `2bfa5203e6000ff09c5c4bfc5d4fde98f79d98bd62309918962cfff5a487486f` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/shutdown_test.go` |
| `internal/runner/storage.go` | `79f088790073d307dbadc4664b71b3f3a5efc1dac73231b29c61cbe614ce3c9c` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/storage.go` |
| `internal/runner/storage_test.go` | `365f33eaa1e99f5de79526e72be56ff242d4baccc50f3b8b3d9a9be0491caa12` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/storage_test.go` |
| `internal/runner/sync_linux.go` | `cbee18ee506b2b0ef53a493ca02d883b223cfe362ffe941729c01d539f6a3c39` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/sync_linux.go` |
| `internal/runner/types.go` | `a980eceec8bc084353300b2655d8ddb922d3ab49773fd7dea4f9c40ca39b7529` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/types.go` |
| `internal/runner/verification.go` | `cf68fcf7cf3e72331292d54a5d9fb16f51187c163e6ede296be8bc1cd700f3bb` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runner/verification.go` |
| `internal/runnerclient/client.go` | `8e9f1a94de888d46f10b0e2960ee45dbeb7692fc72bd930bacff9e3826d9ce85` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/client.go` |
| `internal/runnerclient/docker_integration_test.go` | `095abeabee7bfcf1788de43555b34eb7c252fff059b75fad42652756413e12d6` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/docker_integration_test.go` |
| `internal/runnerclient/errors.go` | `085d350982ec3fd60b322d2eba4a4496ebfc43f74c3cee5a67174b8b86038b34` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/errors.go` |
| `internal/runnerclient/execution_benchmark_test.go` | `eb820cece4bc79dda4c5fd259b69c42fd10f2c1e9a15a68b4c256d346e4fabf2` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/execution_benchmark_test.go` |
| `internal/runnerclient/fault_integration_test.go` | `dc9edd5a17c43dcb8aad33cdc91ca2b5e187cec12956d6415d914c5e47556ecb` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/fault_integration_test.go` |
| `internal/runnerclient/logs_test.go` | `c2191177d04b2398517e1ffcfe57faee5f8c2101bc87819258522b95651f9e5d` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/logs_test.go` |
| `internal/runnerclient/mapping.go` | `e8625fdf28da9c33abca385c327b8e50006408ecf0f0d94fffa9107fa7d8d8b4` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/mapping.go` |
| `internal/runnerclient/server.go` | `3c02f9f60d0813d0703503ef03fef8807a7a42b53923d5419951acf2d112f8d7` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/server.go` |
| `internal/runnerclient/telemetry.go` | `0b73dc6e0bf2140a041ddbcc42b4ba8e1eec497c82ed69b9e66e0cde9e34ddac` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/telemetry.go` |
| `internal/runnerclient/transport.go` | `80682010f2b0932ee0002e323a5420245ec9a178df3d9b107551b30f1342a77e` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/transport.go` |
| `internal/runnerclient/transport_test.go` | `f67a80b7688fb714dae1598a7659340aeeb2ac99271590df67c3e150eb4fd703` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/runnerclient/transport_test.go` |
| `internal/sandbox/docker.go` | `2ceeccd49c93d9a7502fa99fe3d25ca9d67c39a975a2f05d4187222cbfd7831f` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/docker.go` |
| `internal/sandbox/docker_attach.go` | `267e80742e8d636fb7ffa48feaaf1144dfe1b6ce8fcf42fb08ef3bb60fa4983b` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/docker_attach.go` |
| `internal/sandbox/docker_output_test.go` | `d021775c7b4ef8e9704a46681e6a0a570a86250a1cab003d7c14be4f418a6b63` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/docker_output_test.go` |
| `internal/sandbox/docker_test.go` | `e75c829662cc61c230c7e69779930e91998859b37482cea3b36d911fc8913c31` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/docker_test.go` |
| `internal/sandbox/logs.go` | `e9f2a28b84fbcbb28a3606e567bb58a5b8c0b27a0c2777009737205e4857bafc` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/logs.go` |
| `internal/sandbox/logs_nomount_integration_test.go` | `804fc65f6347fd31ab94a68614f6bd546709d7d2c162f2421c2bf43e77e74149` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/logs_nomount_integration_test.go` |
| `internal/sandbox/logs_test.go` | `526023cd84695ba08555beb6ad67331127aed60ae3c18f68eb675fe20477b1bb` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/logs_test.go` |
| `internal/sandbox/quota_linux.go` | `a1dd994b6c8c6839078a3218ff20684410c9adb42b33c1b1dcc037f108415d36` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/quota_linux.go` |
| `internal/sandbox/quota_linux_test.go` | `de23ad77d0cb648d8d5a43e15726969b01af372ba7286bcc6ff8dcd6bac86746` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/quota_linux_test.go` |
| `internal/sandbox/types.go` | `f870713276a0057d07369dd3d39fc2737ffeb280175e1aa907196d0a36a8402a` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/types.go` |
| `internal/sandbox/volume_linux.go` | `130208395c4ad95012307e1238daafb3faf2b7f19e1c93f7fc31ca43dbc239e2` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/sandbox/volume_linux.go` |
| `internal/telemetry/README.md` | `19086507ca7e273745b7f398e604411a810555190f92a8d64c106d7f770b2065` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/README.md` |
| `internal/telemetry/hooks.go` | `5d311b0bc479665a76ac70467c1ff6710a7ecb51bf9e235597527c6dfc597429` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/hooks.go` |
| `internal/telemetry/http.go` | `038f5714b3a597696e0ff2b2db51a8b8511ce61ebdc84ee14d756424f308ab51` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/http.go` |
| `internal/telemetry/http_flush_test.go` | `8f1831e5817580987fc601705ca393e7411b3eb4524a25c4d50a5533ce3c3478` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/http_flush_test.go` |
| `internal/telemetry/listener.go` | `36729b268158f59395077c24d50e2dc2f4243e00d5791934fb00639c8c047568` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/listener.go` |
| `internal/telemetry/operational.go` | `ea580255d2108fae135a6afa45d57ac91e8f64781a34f56dbb0599b94e9a61e0` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/operational.go` |
| `internal/telemetry/outage_test.go` | `4de180b99a7fb93606550a884d8a5298bc68de54e420727805c033c7de9db8f8` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/outage_test.go` |
| `internal/telemetry/phases.go` | `38498192be7641a80a77f997737899fd9cc4661cee0fb5c8df4eb68fd1cf2232` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/phases.go` |
| `internal/telemetry/phases_test.go` | `f4222169f03593e7081f5836fa3b0ba200cfae5e8616ae530b32785b3d3a9ae7` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/phases_test.go` |
| `internal/telemetry/telemetry.go` | `09001cf7da4272302124aafd9f0170a0383af1e630fbf87f54a3e85685803ca4` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/telemetry.go` |
| `internal/telemetry/telemetry_test.go` | `b502597869c20e6263abb8e49fd5b6668d0e145cc499650f03d3053946079eaf` | `/home/postedism/Desktop/mini claude code/forge-runtime/internal/telemetry/telemetry_test.go` |
| `proto/check-generated.sh` | `708af64f9f2517674e267e7aef646ea4215798dc69d028fe6ee7fdc9960f9d9a` | `/home/postedism/Desktop/mini claude code/forge-runtime/proto/check-generated.sh` |
| `proto/runner/v1/doc.go` | `eb09c8677b9383040cefd53476d5d0290e44ed1ee042ed41506605df36d76581` | `/home/postedism/Desktop/mini claude code/forge-runtime/proto/runner/v1/doc.go` |
| `proto/runner/v1/generate.go` | `f6c6611d5330f1292fe01e72c906c5193d53dcfb4eec5519cb71d268309a5b49` | `/home/postedism/Desktop/mini claude code/forge-runtime/proto/runner/v1/generate.go` |
| `proto/runner/v1/runner.pb.go` | `ac2425fd86854b42d5f98a48ff1493f055d3bddb203eb4b406164027628e83dd` | `/home/postedism/Desktop/mini claude code/forge-runtime/proto/runner/v1/runner.pb.go` |
| `proto/runner/v1/runner.proto` | `df1b356efa73e8a1b313b8af8dcf2a932a8911abe8d5121f41f3344b6616ab51` | `/home/postedism/Desktop/mini claude code/forge-runtime/proto/runner/v1/runner.proto` |
| `proto/runner/v1/runner_grpc.pb.go` | `cf3435798a3e5c5eac1e585d2db3c1d6884533a9aac55c8fb382046a95b7489c` | `/home/postedism/Desktop/mini claude code/forge-runtime/proto/runner/v1/runner_grpc.pb.go` |
| `scripts/faults/README.md` | `823d8177134d29dcdca70908247bd2673cb28d47001d359e2deb46d1212cfe18` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/faults/README.md` |
| `scripts/faults/run-runner-matrix.sh` | `ba492f0d554f634020a7c7302a2ac859ed28a4df0b9cd89df7ba00d0c53d7c03` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/faults/run-runner-matrix.sh` |
| `scripts/workspace-volumes/.gitignore` | `32dae3052f331ee34d628ef535709b301259a45df7c7522c4d35dcf49873f00b` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/workspace-volumes/.gitignore` |
| `scripts/workspace-volumes/README.md` | `35f8984cb42f28ecc3eb0a20d62d181e83ce88b328c63206f7e41a98ba502f80` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/workspace-volumes/README.md` |
| `scripts/workspace-volumes/close-project-volumes.py` | `a19c9c372f3c72e15685f9031fac6a939f2d0601d9b8c940141ad50f7c47b78a` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/workspace-volumes/close-project-volumes.py` |
| `scripts/workspace-volumes/common.py` | `bf50b9bfaef24a1d6b2980495a6d84baa68ab10b6184ba21b56a0b5e89229bc2` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/workspace-volumes/common.py` |
| `scripts/workspace-volumes/mount.py` | `7b031d71fa71fbcebaad63c85b42a34c23b40491ad8e136694ec1b33482c8401` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/workspace-volumes/mount.py` |
| `scripts/workspace-volumes/test_volumes.py` | `f2946b18384a1735e64496b5207cfafe81a06f45c09c31527986dfc868d72bb6` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/workspace-volumes/test_volumes.py` |
| `scripts/workspace-volumes/volumes.py` | `683ebc5e3538ba65a701b4d7cad17d6e21d12cb1ab1cfc54835d2689718cd4bc` | `/home/postedism/Desktop/mini claude code/forge-runtime/scripts/workspace-volumes/volumes.py` |
| `testdata/graders/check.py` | `086e17fe05520665766f4ec409a6fdb0d8c9576d2f2661243a67b7fadfdf112f` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/graders/check.py` |
| `testdata/graders/go-check.sh` | `3236af5143ce07ce46caf4cbae6086afc6c41bb6e9a8b5b37d95bd366589dc95` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/graders/go-check.sh` |
| `testdata/graders/invoke.py` | `74d2aad5e67606832b29f48813eddbdadab844bfa2d7213cd3cdfdff066ffa4e` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/graders/invoke.py` |
| `testdata/repairs/clamp/expected/app.py` | `8b7013ab7602c3a420096a953e9b55aa7d8d852abbb55f2190cd4933bdb05d30` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/clamp/expected/app.py` |
| `testdata/repairs/clamp/source/app.py` | `74dbba6926c7c09da1cbaf9063c78e47eef6bd461e3341bed825ee8b1f34027b` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/clamp/source/app.py` |
| `testdata/repairs/clamp/task.txt` | `7039a44dcb71f7687b289c24b55ffa8f7a4b731b0b52f2bef243512788854f9a` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/clamp/task.txt` |
| `testdata/repairs/expiry/expected/app.py` | `4df13aad7cfd2592fd4213a8d8b98b16e4313ef2d3c166020e7da9334282fbc0` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/expiry/expected/app.py` |
| `testdata/repairs/expiry/source/app.py` | `476068c1c3d47bb90396c50da8d1d3329d2a6fc9186ff77131d16c868a883445` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/expiry/source/app.py` |
| `testdata/repairs/expiry/task.txt` | `6daef95e7749cf5c1df55fa0cb42112e3bca62a01caeb31ed0ee56c094621ab1` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/expiry/task.txt` |
| `testdata/repairs/go-ceil-div/expected/go.mod` | `e2a28d660f7f9fa5951e35102d960b961413cae3a28faec63624227f6e3fd8d1` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/go-ceil-div/expected/go.mod` |
| `testdata/repairs/go-ceil-div/expected/main.go` | `6dc427c015aef5fb7677f09329b33fd0696a1727449d36075c74f61efa1dd603` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/go-ceil-div/expected/main.go` |
| `testdata/repairs/go-ceil-div/source/go.mod` | `e2a28d660f7f9fa5951e35102d960b961413cae3a28faec63624227f6e3fd8d1` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/go-ceil-div/source/go.mod` |
| `testdata/repairs/go-ceil-div/source/main.go` | `ef14845b81030edcfca8607e9e3e6fefc9645e75c28fe1f982e107bb742a83c2` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/go-ceil-div/source/main.go` |
| `testdata/repairs/go-ceil-div/task.txt` | `9ed3b82470c32d928dc79c6fe1b95e7c2faf391d526be5ad726f01292b13ac8e` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/go-ceil-div/task.txt` |
| `testdata/repairs/ranges/expected/app.py` | `c91fbf3b3a99145a5512c914c9be59ac281434ef74067724925f75703416e6e6` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/ranges/expected/app.py` |
| `testdata/repairs/ranges/source/app.py` | `95a0dff72f9df7628ebead1621e110ba305f12c838d496295a1b1f6577c02d1a` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/ranges/source/app.py` |
| `testdata/repairs/ranges/task.txt` | `8ac163855963257446fe5d76fe9aa90212f48be4c6a0eb7f20f3d7fddef07d7f` | `/home/postedism/Desktop/mini claude code/forge-runtime/testdata/repairs/ranges/task.txt` |
