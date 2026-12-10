<p align="center">
  <img src="icons/icon128.png" alt="Claude Tuner" width="80" />
</p>

<h1 align="center">Claude Tuner</h1>

<p align="center">
  Claude·ChatGPT·Gemini 한도에 <i>언제</i> 닿는지 안다 — 실시간 게이지·리셋 예측,
  그리고 어디서도 보여주지 않는 사용 이력. 확장 하나로, 모든 AI를, 개인도 팀도
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/claude-tuner/ajnnckikagphjbgpicpoffockabnhond"><img src="https://img.shields.io/badge/Chrome_Web_Store-설치-4285F4?logo=googlechrome&logoColor=white" alt="Chrome Web Store" /></a>
  <a href="https://claudetuner.com/dashboard/?demo=true"><img src="https://img.shields.io/badge/라이브_데모-대시보드-FF6B35" alt="라이브 데모" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/chaehyun2/claudetuner" alt="License" /></a>
  <a href="README.md"><img src="https://img.shields.io/badge/lang-English-blue" alt="English" /></a>
</p>

<p align="center">
  전 세계 수천 명의 Claude·ChatGPT·Gemini 사용자가 이용 중 — 개인 Pro부터 Enterprise 팀까지.
</p>

---

<p align="center">
  <img src="docs/screenshots/dashboard-top.png" alt="대시보드 — 사용률 게이지, 플랜 적합도, 주간 트렌드" width="720" />
</p>

## 왜 Claude Tuner?

AI 사용량 한도는 불투명합니다 — 얼마나 썼는지, 언제 리셋되는지, 내 플랜이 맞는지 알 수 없습니다. 게다가 이제는 대부분 여러 AI를 함께 씁니다. Claude Tuner가 해결합니다.

- **모든 한도 확인** — Claude·ChatGPT(Codex)·Gemini의 5시간 / 7일 사용률 게이지 + 리셋 카운트다운을 팝업 하나에서
- **Claude Code도 포함** — claude.ai·데스크톱 앱·Claude Code가 하나의 구독 사용량 풀을 공유하므로 CLI 소비도 같은 게이지에 잡힙니다. 다만 Anthropic이 그 풀을 단일 수치로만 노출해서, 표면별 분리가 아니라 합산 값입니다
- **리셋 예측** — 윈도우 종료 전에 한도 도달 여부를 미리 확인, 7일 예측 정확도 대폭 개선
- **최적 플랜 찾기** — Pro, Max 5x, Max 20x "만약에" 시뮬레이션 + 5h/7d 독립 평가
- **팀 모니터링** — Claude·ChatGPT·Gemini를 아우르는 무료 대시보드, 멤버별 분석·초과 추적·그룹 비교 + 누가 누구 사용량을 볼지 조회 권한 제어

## 스크린샷

| 사용량 트렌드 | 팀 대시보드 |
|:-:|:-:|
| ![5h/7d 사용량 트렌드 차트](docs/screenshots/dashboard-charts.png) | ![팀 개요 — 레이스 및 통계](docs/screenshots/team-overview.png) |

| 인사이트 | 멤버 분석 |
|:-:|:-:|
| ![전체 인사이트 — 플랜 및 사용률 분포](docs/screenshots/insights.png) | ![멤버별 사용량 분석](docs/screenshots/members.png) |

## 주요 기능

<details open>
<summary><b>실시간 사용량 모니터링</b></summary>

- 5시간 / 7일 사용률 게이지 — **Claude·ChatGPT(Codex)·Gemini**를 나란히
- Claude·ChatGPT·Gemini 화면에 직접 삽입되는 인페이지 사용량 게이지 (팝업 불필요)
- 리셋 카운트다운 타이머
- 툴바 배지로 현재 사용량 표시
- 6단계 속도 표시기 (safe → critical)
- 스파크라인 차트로 추세 확인
- 멀티 조직·멀티 계정 지원 (자동 감지 또는 고정, 드래그로 순서 변경)
</details>

<details open>
<summary><b>스마트 알림 & 예측</b></summary>

- 현재 소비 속도 기반 리셋 시점 사용량 예측 — 재설계된 7일 예측으로 정확도 대폭 개선 (일주기 재가중 + 적응형 평활)
- 임계값 알림 (80%, 95%)
- 주간 사용 리포트 (이메일)
- 모델별 토큰 사용량 추정
- 모델 스코프 주간 한도 추적 (Anthropic이 주간 버킷을 갖는 모델을 주기적으로 교체합니다)
- 429 제한 실시간 감지
</details>

<details open>
<summary><b>AI 크로스체크</b> — 베타</summary>

- 질문 하나로 **Claude·ChatGPT·Gemini**의 답변을 나란히 — 내 브라우저에서, 이미 로그인된 계정 그대로. API 키 불필요
- 각 AI 입력창의 버튼 하나로 시작. 후속 질문은 전체 또는 한 열에만, 「요약·비교」로 한 AI에게 나머지 답변을 판정시킬 수 있음
- 최근 대화(검색·이어가기)와 시크릿 대화(Claude·Gemini는 임시 대화, ChatGPT는 사후에 기록에서 숨김)
- 무료 하루 30회, [Premium](https://claudetuner.com/pricing/)은 무제한. 질문·답변은 Claude Tuner API로 전송되지 않으며 API는 하루 한도용 횟수만 셈
- 웹 셸: [claudetuner.com/multiai](https://claudetuner.com/multiai/). 소스: `compare.html`, `bg/compare.js`, `ui/compare*` — 프로바이더 클라이언트는 비공개 `vendor-ai/` 모듈(아래 *수동 설치* 안내 참조)
</details>

<details>
<summary><b>플랜 시뮬레이션 & 최적화</b></summary>

- "만약에" 시뮬레이션 (Pro / Max 5x / Max 20x)
- 플랜별 초과일 수 비교
- 업그레이드 / 다운그레이드 추천
- 비용 효율성 분석
</details>

<details>
<summary><b>플랜 적합도 점수</b></summary>

- 현재 구독의 적합도 한눈에 확인
- Claude Tuner 사용자 중 백분위 순위
- 사용량 분포 히스토그램
</details>

<details>
<summary><b>시간대별 활동 히트맵</b></summary>

- 24×7 사용 패턴 히트맵
- 피크 시간대와 여유 시간대 파악
- 평일 vs 주말 비교
</details>

<details>
<summary><b>팀 대시보드</b> — 모든 멤버 무료</summary>

- **멀티 서비스** — Claude·ChatGPT·Gemini 팀 사용량을 대시보드 하나에서 추적
- **조회 권한 제어** — 관리자가 멤버별로 누구의 사용량을 볼 수 있는지 직접 지정
- 멤버별 사용량 분석 및 한도 초과 추적
- 토큰 사용량 리더보드 및 비용 분석
- 초과 추적 및 플랜 업/다운그레이드 추천
- 그룹별 사용량 비교 분석
- 일일 팀 리포트 및 주간 개인 리포트
- 학습 데이터 정책 모니터링
- 도메인 기반 자동 초대 및 그룹 관리 (관리자)
- 조직 단위 사용량 옵트아웃 (특정 조직을 공유 화면에서 숨김)
- CSV / Excel 내보내기
</details>

## 지원 플랜

모든 Claude.ai 유료 플랜을 완전 지원합니다. ChatGPT (Free / Go / Plus / Pro / Team), Gemini (Free / AI Plus / Pro / Ultra / Workspace)도 팝업·대시보드에서 추적됩니다 (베타).

| 플랜 | 5h 한도 | 7d 한도 | 추가 |
|------|---------|---------|------|
| Pro (1x) | ● | ● | — |
| Max 5x | ● | ● | — |
| Max 20x | ● | ● | — |
| Team Standard | ● | ● | — |
| Team Premium | ● | ● | — |
| Enterprise (seat-based) | ● | ● | Spending cap |
| Enterprise (usage-based) | — | — | Spending cap |

## 설치

### Chrome Web Store (권장)

<a href="https://chromewebstore.google.com/detail/claude-tuner/ajnnckikagphjbgpicpoffockabnhond">
  <img src="https://img.shields.io/badge/설치-Chrome_Web_Store-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Chrome Web Store에서 설치" />
</a>

### 수동 설치 (개발자 모드)

```bash
git clone https://github.com/chaehyun2/claudetuner.git
```

1. `chrome://extensions/` 열기
2. **개발자 모드** 활성화
3. **압축해제된 확장 프로그램을 로드합니다** 클릭 후 클론한 폴더 선택

> **안내 — 이 저장소에 없는 모듈이 하나 있습니다.** `vendor-ai/`(AI 크로스체크가 사용자 대신 Claude·ChatGPT·Gemini 웹 세션과 대화하는 클라이언트)는 비공개 패키지로 **여기에 공개되지 않습니다**. `background.js`가 이 모듈을 import하므로, 이 저장소를 그대로 클론해 **압축해제 확장 프로그램으로 로드하면 동작하지 않습니다**(누락된 import로 서비스 워커가 시작되지 않음). 실행은 Chrome Web Store 빌드로, 이 저장소는 나머지 코드를 읽고 감사하는 용도로 쓰세요. 그 외 모든 파일은 스토어 패키지와 동일합니다(아래 *CWS 빌드 검증* 참조).

## 작동 방식

```
사용자 ──→ Claude.ai / ChatGPT / Gemini ──→ Claude Tuner 확장 ──→ Claude Tuner API 서버
                                              (사용량 데이터 읽기)    (히스토리 저장 & 분석)
                                                    │
                                                    ▼
                                              확장 팝업              웹 대시보드
                                            (게이지 & 알림)     (차트, 팀, 인사이트)
```

1. **수집** — 확장이 claude.ai가 스스로 쓰는 것과 같은 계정 usage 엔드포인트, 그리고 ChatGPT·Gemini에서 사용량을 읽습니다 (대화 내용은 절대 수집하지 않음). Claude 구독 풀이 공유되므로 Claude Code·데스크톱 앱에서 쓴 양도 여기 포함됩니다
2. **분석** — 스냅샷을 API 서버로 전송, 히스토리 저장 및 분석 수행
3. **표시** — 팝업에서 실시간 게이지를 보거나, [웹 대시보드](https://claudetuner.com/dashboard)에서 상세 분석

## 셀프 호스팅

`config.js`를 수정하여 자체 서버를 사용할 수 있습니다:

```js
const CT_CONFIG = {
  DEFAULT_SERVER_URL: 'https://your-server.example.com',
  SITE_URL: 'https://your-dashboard.example.com',
};
```

로그인한 사용자는 로그인할 때 발급되는 사용자별 토큰으로 인증합니다. 공용 API 키는 없습니다.

서버 API 명세는 [API.md](API.md)를 참조하세요.

## 개인정보 보호

- 대화 내용은 **절대 수집하지 않습니다** — 메시지, 파일, 프롬프트 없음
- AI 크로스체크: 질문은 내 브라우저에서 내 로그인 세션을 통해 각 AI로 전달되고, Claude Tuner API는 한도용 횟수와 질문의 내용 없는 특성(길이 구간·문자체계·줄수 구간·코드/링크 포함 여부)만 받습니다 — 질문·답변 본문은 받지 않습니다
- 사용률, 리셋 시각, 플랜 정보, 조직 멤버십만 수집
- 셀프 서비스 계정 삭제 가능
- 개인정보처리방침: [claudetuner.com/privacy](https://claudetuner.com/privacy/)

<details>
<summary><b>아키텍처</b></summary>

```
popup.html/js          팝업 UI (사용량 게이지, 차트, 추천)
options.html/js        설정 페이지 (주기, 알림, 조직 선택)
background.js          Service worker (알람 스케줄링, 메시지 라우팅)
  bg/collect.js        메인 수집 엔진 (Claude.ai API -> 서버)
  bg/plan.js           플랜 감지, 변경 실행, 추천
  bg/api.js            Claude.ai API 래퍼 (듀얼 인증 fallback)
  bg/storage.js        Chrome storage 헬퍼
  bg/constants.js      설정 상수
  bg/badge.js          툴바 배지 업데이트
  bg/notifications.js  사용량 알림, 리셋 알림
  bg/analytics.js      GA4 이벤트 트래킹
  bg/compare.js        AI 크로스체크 서비스 워커 측 (한도, 프로바이더 세션)
compare.html / ui/     AI 크로스체크 페이지 (claudetuner.com/multiai가 프레임)
vendor-ai/             프로바이더 웹세션 클라이언트 — 비공개, 이 저장소에 없음
config.js              중앙 설정 (서버 URL, 사이트 URL)
content.js             Content script (메시지 중계)
page-script.js         Claude.ai에 주입 (페이지 인증으로 fetch)
i18n.js                다국어 헬퍼
_locales/              영어 및 한국어 번역
```

**빌드 스텝 없음** — 이 저장소의 소스 파일은 Chrome Web Store에 게시된 것과 동일합니다(단 `vendor-ai/`는 비공개라 여기에 없음).

</details>

## 기여

[CONTRIBUTING.md](CONTRIBUTING.md)를 참조하세요.

## 보안

[SECURITY.md](SECURITY.md)를 참조하세요.

## 라이선스

[MIT](LICENSE)

---

<sub>Claude Tuner는 Anthropic과 제휴하거나 보증받지 않습니다. 토큰 한도는 커뮤니티에서 관찰한 추정치이며 공식 수치가 아닙니다.</sub>
