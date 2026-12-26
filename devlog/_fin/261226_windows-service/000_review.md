---
created: 2026-12-26
updated: 2026-12-26
tags: [cli, windows]
---
# Windows 로그인 서비스

기준 dev 37592256, LilMGenius의 #558 f2565be2를 그대로 이어받는다.

1. CLI install/start/stop/restart/repair/uninstall에서 스케줄러 조회 실패와 소유권 불일치를 먼저 거부한다.
2. 스케줄러 작업이 가리키는 경로와 런처의 설정 경로를 확인한다. 기존 사용자 설정이나 다른 서버는 건드리지 않는다.
3. 작업 종료·삭제가 거절되면 상태와 파일을 보존한다. stop --service와 데스크톱의 PID 확인을 유지한다.
4. 임시 경로와 대체 실행기로 실패·성공 경로를 재현한다. typecheck, npm test, CLI 빌드와 lint를 실행한다.

실제 Windows 로그인과 복구는 Windows에서 별도 확인한다. 사용자 환경에 서비스를 등록하지 않는다.

## 검증
원본에서 삭제 거절 테스트가 Missing expected exception으로 실패했다. 보강 후 조회 실패, 설정 불일치, 삭제 거절과 성공을 포함한 126개가 통과했다. macOS Node 24.17.0에서 typecheck, typecheck:tests, lint, test:inventory, ui:build, build:server, build:cli가 통과했다. npm test는 5,755개 통과, 9개 건너뜀, 실패 0개다. Windows Script Host 실행 및 실제 로그인은 미검증이다.
