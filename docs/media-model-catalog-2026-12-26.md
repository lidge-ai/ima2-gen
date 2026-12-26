# Media model catalog audit — 2026-12-26

Public documentation reviewed on 2026-12-26, 04:31–04:58 UTC (13:31–13:58 KST), against dev 37592256. Tests use injected transports. No paid requests or account checks were made. Availability and spend still depend on the selected account. Dates below refer to vendor announcements or shutdowns. Unchanged adapters were screened for changes, without independently recertifying every curated route or price.

## Reflected changes

- Google Nano Banana 3 is registered as `google/nano-banana-3` with upstream `gemini-nano-banana-3`, 1K/2K/4K/8K, 14 input images, and documented output prices.
- BytePlus Seedance 2.6 and 2.6 Flash use the exact ModelArk IDs, task creation response shape, region rule, duration and resolution limits, and token pricing.
- PixVerse V7 and V6 Max use the exact lowercase IDs. V7 exposes text/image generation at 3–60 seconds and up to 2K. V6 Max exposes text/image generation at 1–15 seconds.
- ElevenLabs adds `eleven_flash_v2_5` for the speech endpoint (voice ID, binary audio, 40,000 characters, $0.04 per thousand). The conversational model is documented for the dialogue WebSocket and is excluded. The older `eleven_turbo_v2_5` remains labeled deprecated because the official page recommends Flash but gives no removal date.
- Five Stability image and upscale entries were removed from the executable catalog because the official release notes retire those APIs on 2026-12-10 at 23:59 EST. Stable Audio 2.5 and 3.0 remain.
- The OpenAI planning catalog adds official `gpt-6.3-astra` to the existing GPT lane and UI/config projections.

## Deliberately held back

- Mirelo SFX 2.1 is announced for Mirelo and Runway, while the inspected developer API documentation still specifies SFX 2.0. No `sfx-2.1` wire ID or response contract was added.
- Kling 4.5 Preview is documented as early access with API access for selected enterprise customers. It was not added to the general API-key catalog without a confirmed access policy.
- Nano Banana 3 SVG, segmentation, upsampling, and mask controls remain outside the existing request schema. This avoids overlapping the SVG and Images 2.6 lane.
- OpenAI Images 2.6 and SVG behavior remain with #566. ImagineArt remains with #562. Atlara remains with #559. MiniMax speech remains with #550. Provider Adapter v1 remains with #150.

## Official references

| Provider | Documentation | Checked |
| --- | --- | --- |
| Google | https://aistudio.google.com/docs/models/gemini-nano-banana-3, https://aistudio.google.com/docs/image-generation, https://aistudio.google.com/docs/pricing, https://aistudio.google.com/docs/deprecations | 2026-12-26 |
| BytePlus ModelArk | https://docs.byteplus.com/en/docs/modelark/seedance-2-6, https://docs.byteplus.com/en/docs/ModelArk/create-video-generation-task-api, https://docs.byteplus.com/en/docs/ModelArk/model-pricing, https://docs.byteplus.com/en/docs/modelark/model-list | 2026-12-26 |
| PixVerse | https://docs.platform.pixverse.ai/text-to-video-13016634e0, https://docs.platform.pixverse.ai/image-to-video-13016633e0, https://docs.platform.pixverse.ai/pixverse-api-pricing-2394995m0, https://docs.platform.pixverse.ai/quick-start-2394985m0 | 2026-12-26 |
| ElevenLabs | https://elevenlabs.io/docs/overview/models, https://elevenlabs.io/docs/api-reference/text-to-speech/convert, https://elevenlabs.io/pricing/api | 2026-12-26 |
| Stability AI | https://docs.stability.ai/release-notes, https://docs.stability.ai/pricing, https://docs.stability.ai/api-reference/stable-audio/text-to-audio | 2026-12-26 |
| OpenAI | https://developers.openai.com/api/docs/models/gpt-6.3-astra, https://developers.openai.com/api/docs/guides/image-generation | 2026-12-26 |

## Access, costs and compatibility

- [OpenAI model access](https://developers.openai.com/codex/models) depends on the signed-in account. The [API country list](https://developers.openai.com/api/docs/supported-countries) also applies. The Responses planner emits tool calls and bills tokens separately ($8 input and $40 output per million standard short-context tokens). Explicit `gpt-6.3-astra` uses at least low reasoning. Luna stays the default. The existing `astra` shorthand still selects 6.2. [GPT Image 2 API shutdown](https://developers.openai.com/api/docs/deprecations) is scheduled for 2027-02-10. That date does not establish ChatGPT backend policy.
- [Google lifecycle](https://aistudio.google.com/docs/deprecations#nano-banana-models) lists Banana 3 from December 8 and 2.5 Flash Image until 2027-03-15. Core `nano-banana-3` uses generateContent with a [Gemini key in supported regions](https://aistudio.google.com/docs/available-regions) or [Vertex global](https://docs.cloud.google.com/gemini/platform/models/gemini/nano-banana-3) service credentials. Core retains its three-reference ceiling and 1K–4K tiers. The [dimension table](https://aistudio.google.com/docs/image-generation) gives 832×1248 at 2:3 and 1K. The picker, public and Vertex requests and output estimate also recognize the previous 848×1264 selection as 1K. Other custom dimensions retain the longest-edge rule. Media uses v1beta Interactions with the Gemini key and reads inline image data from model output steps. Output-only estimates exclude input and reasoning. [Omni 1.1](https://aistudio.google.com/docs/omni) stays selectable for saved requests. Google serves it on 1.2 at [1.2 rates](https://aistudio.google.com/docs/pricing#gemini-omni-1.2-flash). Reseller rates are independent.
- BytePlus uses regional ARK bearer keys. Restrict 2.6 to the documented ap-southeast-1 region. No automatic host switch. The [task creation API](https://docs.byteplus.com/en/docs/ModelArk/create-video-generation-task-api) supports MP4 and MOV on both 2.5 and 2.6 series, including Flash. [Video tasks](https://docs.byteplus.com/en/docs/modelark/get-video-generation-task-api) return an ID then content.video_url on success. The December 25 tutorial and pricing table agree on 720p and 1080p for Flash and additionally 4k for full. Hold Flash 480p because price tables differ across locales. Prices are list rates per 1,000 tokens, converted from per million, with separate video input rates. Discounts and billing minima vary.
- PixVerse uses the production API host, API-KEY and a fresh trace UUID. Read Resp.video_id and poll for the video URL. The endpoint minimum of 3 seconds takes precedence over the [overview](https://docs.platform.pixverse.ai/model-capability-map-2394982m0). The 225 credits/USD reference excludes plan discounts. The [V7 rate](https://docs.platform.pixverse.ai/pixverse-api-pricing-2394995m0) depends only on resolution for text and image inputs. Five seconds at 720p costs 80 credits (about $0.3556) with or without audio. V7 fusion is outside this change.
- ElevenLabs uses [xi-api-key](https://elevenlabs.io/docs/api-reference/authentication) on the standard host. [Isolated workspaces](https://elevenlabs.io/docs/overview/administration/data-residency) require their own environment. Stability retains the bearer key and $0.08 base audio generation. Its [2.5 response](https://docs.stability.ai/api-reference/stable-audio-2/text-to-audio) is synchronous, while 3.0 returns a job ID.

## Other providers and routes reviewed

| Provider and source | Scope and reason for keeping existing routes |
| --- | --- |
| [xAI](https://docs.x.ai/developers/release-notes) | Imagine Image 2.0 and Video 1.5/Lite are present. The November 2 quality retirement already has compatibility handling. Keep key and OAuth lanes distinct. |
| [Antigravity](https://antigravity.google/blog/nano-banana-3/) | The announcement covers the agent tool. It does not establish an explicit local CLI selector. |
| [NovelAI](https://docs.novelai.net/en/image/models/) and [ComfyUI](https://docs.comfy.org/basic-concepts/workflow) | V5 Full is present. Local workflows remain user-defined. |
| [Veo](https://docs.cloud.google.com/gemini/platform/models/veo/3-1-generate) | 3.1 generate, fast and lite 001 already use a separate Vertex account. |
| [BytePlus Vision](https://docs.byteplus.com/en/docs/byteplus-vision/omnihuman-2-0-video-generation) | Keep OmniHuman 2.0 on its separate signed service. |
| [Kling](https://kling.ai/document-api/updates/api) and [billing](https://kling.ai/document-api/pricing/base/video) | 4.5 Preview has new endpoints, draft semantics and promotional units. Hold for account eligibility and task result verification. Never substitute a legacy access key. |
| [Alibaba](https://www.alibabacloud.com/help/en/model-studio/newly-released-models) | HappyWan and Prime need a separate regional pricing and request mapping beyond Wan 3 and HappyHorse. |
| [MiniMax](https://platform.minimax.io/docs/api-reference/video-generation-v2-create) | H3 and H3 Max exist. Keep global and China keys separate. |
| [Vidu](https://platform.vidu.com/docs/api-reference/video-models/vidu-q4-preview/image-to-video) | Keep the exact viduq4-preview ID. |
| [Tencent](https://www.tencentcloud.com/document/product/1300/84930) and [VOD](https://www.tencentcloud.com/document/product/266/76684) | WAND 1.0 Lite and Mingmou use separate contracts. AtlasCloud Vega 1.5 does not establish a direct ID. |
| [Sync](https://sync.so/docs/models/sync-3), [HeyGen](https://developers.heygen.com/docs/models/heygen-video), [VEED](https://api.veed.io/models) | Sync 3, HeyGen Video 1 and Avatar 6 are present. No confirmed replacement endpoint for Fabric 1.0 in this review. |
| [Topaz](https://developer.topazlabs.com/) | Keep prob-4, Standard V2 and Redefine. Additional enhancement filters need filter-specific parameter validation. |
| [Mirelo](https://mirelo.ai/blog/mirelo-sfx-2-1-runway) and [API changes](https://mirelo.ai/changelog) | December 15 launch does not establish a public v3 request and price for SFX 2.1. |
| [Cartesia](https://docs.cartesia.ai/build-with-cartesia/tts-models/latest) | sonic-3.6 is already the stable selector. |
| [BFL](https://docs.bfl.ai/quick_start/introduction), [Ideogram](https://developer.ideogram.ai/ideogram-api/models), [Recraft](https://www.recraft.ai/docs/api-reference/agents.md) | FLUX 3 Image, Ideogram 4.5 and Recraft 4.1 Flash v2 are present. New video and utility tasks need their own encoding and output handling. |
| [fal](https://fal.ai/kling-4.5), [Replicate](https://replicate.com/blog/kling-4), [WaveSpeed](https://wavespeed.ai/kling-4-5-api), [OpenRouter](https://openrouter.ai/docs/api_reference/videos), [AtlasCloud](https://www.atlascloud.ai/models/kling-4.5-preview), [Sume](https://www.sume.com/docs/models) | Preview availability, IDs, resolutions and units vary. Keep curated catalogs and existing discovery. No guessed cross-provider routes. |
| [Runway](https://docs.dev.runwayml.com/api-details/api_changelog/) and [Higgsfield](https://higgsfield.ai/skills) | Public API announcements do not establish connected MCP schemas or session entitlements. |
| [Together](https://docs.together.ai/reference/images-post), [Fireworks](https://docs.fireworks.ai/api-reference/post-images-generations), [SiliconFlow](https://docs.siliconflow.cn/en/api-reference/images/images-generations), [DeepInfra](https://deepinfra.com/docs/openai_api), [LiteLLM](https://docs.litellm.ai/docs/image_generation), [One API](https://github.com/songquanpeng/one-api) | Custom presets serve user-configured models. Fireworks and SiliconFlow documentation was inaccessible through the research client. No preset or custom endpoint changes. |
