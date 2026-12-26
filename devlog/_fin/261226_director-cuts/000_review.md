---
created: 2026-12-26
updated: 2026-12-26
tags: [studio, workflows]
---
# Director 컷 목록

JUN의 #543 6186e7b0을 dev 37592256 위에 적용한다. 서버의 경로 선택 정책이 원본 작성 이후 추가됐다.

1. 카탈로그의 기본 경로와 정책을 읽어 샷별 길이를 표시한다.
2. 컷을 순서대로 전송하고 단일 duration은 제외한다. 선택한 경로의 길이로 예상 비용을 확인한다.
3. 테스트 서버가 같은 정책으로 길이와 비용을 계산하도록 맞춘다.
4. kit 타입·단위 테스트와 Studio 빌드, Chromium 컷 목록 및 실제 키 없는 서버의 견적을 검증한다. 유료 작업은 보내지 않는다.

## 결과

- 원본 #543의 kit 48개와 Chromium 컷 목록 4개가 통과했다. dev와 합친 원본 트리는 cbad2e416d3d66a0bc79621ee5c1e7906f45e132다.
- 최저가 경로가 6·9초를 지원하지만 화면에는 직결 경로의 4·5초만 나오는 실패를 재현했다. 수정 후 6·9초 선택지와 6초씩 두 컷의 견적 요청을 확인했다.
- npm --prefix studios/kit test 50개, npm --prefix studios/main run test:e2e 117개, kit 및 Studio 타입 검사와 Studio 빌드가 통과했다.
- npm test 5,744개 통과, 실패 0개, 9개 건너뜀. 루트 타입 검사, 테스트 타입 검사, 인벤토리, 서버와 CLI 빌드 통과. lint 오류 0개, 경고 100개.
- 격리된 로컬 서버의 /studio/main/#/director/director-studio에서 5초씩 3컷 견적이 HTTP 200을 반환했다. 한국어 1440px, 영어 390px 화면에서 비용 행 3개와 가로 넘침 0px를 확인했다. 실제 생성은 요청하지 않았다.
- 캡처는 pr-assets 1d1a3b8ca137babcb810b4fa02bc895951aabf54의 261226-director-cuts에 보관했다.
