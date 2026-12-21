# VTK 데모 2 — GitHub → Render 배포

구성 (데모 1과 기기 역할 교체): PC = 키패드 B(숫자표시) + QR / 휴대폰 = 키패드 A(무표시 좌표입력) + 위치 강조 토글

폴더 구조 (저장소 루트에 그대로 위치해야 함):
```
package.json
server.js
public/
  index.html   (PC · 키패드 B)
  m.html       (휴대폰 · 키패드 A)
.gitignore
```

## 1. 로컬에서 Git 초기화 & 커밋
```bash
cd vtk-demo2
git init
git add .
git commit -m "VTK Demo 2: PC=Keypad B, Phone=Keypad A"
git branch -M main
```

## 2. GitHub 새 저장소 생성 후 연결
GitHub에서 New repository → 이름 `vtk-demo2` (README/.gitignore/license 모두 체크 해제, 빈 저장소).
```bash
git remote add origin https://github.com/<사용자명>/vtk-demo2.git
git push -u origin main
```

## 3. Render에서 새 Web Service 생성
1. dashboard.render.com → New → Web Service
2. `vtk-demo2` 저장소 연결
3. 설정:
   - Name: `vtk-demo2`  ← 이것만 입력. "→ URL https://..." 같은 문구를 붙이면 주소가 길어짐
   - Language: Node
   - Branch: main
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: Free
4. Create Web Service → 자동 빌드·배포

포트는 process.env.PORT로 자동 처리됨. 환경변수 불필요. Root Directory는 비움.

## 4. 배포 후
- 발급된 `https://vtk-demo2.onrender.com` 을 PC에서 열고, QR을 휴대폰으로 스캔하여 시연.
- 이후 `git push` 할 때마다 자동 재배포됨.

## 데모 2 시연 흐름
1. PC: 등록(demo-user + 4자리 비밀번호) → 키패드 B(숫자표시) + QR 표시.
2. 휴대폰: QR 스캔 → 무표시 좌표입력 패드(키패드 A) 표시.
3. PC의 숫자판에서 비밀번호 위치를 확인 → 휴대폰의 무표시 패드에서 같은 위치를 순서대로 탭 → 인증 제출.
4. 입력 좌표는 휴대폰에서만 수집·전송되어, PC는 클릭 위치를 알지 못함(데모 1과 대칭).

## 주의
- 무료 플랜 콜드스타트: 약 15분 미사용 시 슬립 → 첫 접속 ~50초 지연. 발표 직전 URL을 한 번 열어 깨워둘 것.
- QR 외부 의존: QR을 외부 서비스(api.qrserver.com)로 생성하므로 발표장 네트워크가 막히면 QR이 안 뜰 수 있음(대체 URL 표시 기능 있음).
- 비밀번호 위치 강조 토글은 휴대폰(키패드 A) 화면에 있으며 기본값은 "꺼짐"임. 강조를 켜면 무표시 패드에 정답 위치가 표시되므로 시연 취지상 발표자 설명용으로만 잠깐 켜고, 실전 입력 시에는 꺼둘 것. (PC 화면에는 강조 기능이 없고 숫자판만 표시됨.)
- QR·세션은 자동 갱신되지 않으며, 필요 시 PC의 "새 챌린지 (새 π 생성)" 버튼으로 수동 갱신함.
- 데모 1과 저장소·서비스 이름·URL이 모두 분리되어 서로 영향 없음.

## 다자 승인 시연 (위임 승인 · 다중 순차 승인) — 2026.12 추가
허브(/hub)는 12/21부터 쓰지 않습니다(/hub, /scan은 첫 화면으로 이동). 아래 주소로 동작합니다. 서버 코드는 `multi-approval.js`.

| 주소 | 기기 | 내용 |
|---|---|---|
| `/` | PC | **첫 화면(12/21 변경)**: 데모 1과 같은 구성. 승인 인원 1·2·3명(기본 2명) 선택, QR + 두 자리 세션 확인 번호, 참여자 차례에 VIK 입력판, 최종 승인 후 8초 뒤 새 요청 |
| `/login.html` | PC | 예전 데모 2 첫 화면(단일 로그인). 주소를 직접 열 때만 사용, 끝나면 첫 화면으로 |
| `/approve` | PC | 승인 요청 만들기 → QR · VIK 입력판 · 승인 현황 · 진행 기록 |
| `/admin` | PC | 필요 승인 인원(1명 = 위임 승인), 등록 방식(WebAuthn/간편), 승인자 추가 QR, 사전 등록 표시, 삭제, 승인 이력, 전체 초기화 |
| `/enroll.html` | 휴대폰 | 관리 화면의 [승인자 추가] QR로 열림. 별명 + PIN 4자리 + 기기 등록 |
| `/tr.html` | 휴대폰 | 체험 모드 QR로 열림. 두 자리 세션 확인 번호 선택 → VNK + 임시번호 1357 (1인 1분) |
| `/ap.html` | 휴대폰 | 승인 QR로 열림. 등록 기기 확인 → 승인 내용 → [승인 진행] → 본인 전용 VNK |

체험 모드(기본, 등록 없음): 첫 화면 `/`에서 바로 시작(또는 `/approve`에서 [체험 모드] → 인원(기본 2명) → [승인 요청] → 참여자가 QR 스캔 후 PC의 두 자리 확인 번호 선택 → 자기 휴대폰 숫자판·임시번호 1357을 보고 PC 입력판에 위치 입력 → 참여자마다 확인 번호가 바뀌고, 인원이 다 차면 최종 승인. 같은 휴대폰은 한 번만 승인.

보안 모드 시연 순서: 관리 화면에서 승인자 등록 → `/approve`에서 요청(필요 인원 선택) → 승인자가 차례로 QR 스캔·[승인 진행] → 각자 휴대폰 숫자판을 보고 PC 입력판에서 위치 입력 → "2/2 승인 완료" → 관리 화면 이력 확인.

규칙: 승인 요청 유효 10분, 1인 입력 차례 90초, PIN 5회 실패 시 그 요청에서 차단, 승인자 1명이 [반려]하면 요청 전체 반려.

### Render 환경 변수 DEMO_SECRET (권장)
등록 정보는 서버 메모리와 승인자 휴대폰(암호화 토큰)에 함께 보관됩니다. Render 무료 서버가 잠들었다 깨어나도 휴대폰 토큰으로 승인자를 복원하려면,
Render 대시보드 → vtk-demo2 → Environment → Add Environment Variable 에서 `DEMO_SECRET` = (아무도 모르는 긴 임의 문자열)을 넣고 저장하세요.
설정하지 않아도 동작하지만, 서버가 재시작되면 승인자를 다시 등록해야 합니다. (재시작 후 관리 화면 목록은 승인자가 휴대폰으로 한 번 접속하면 다시 채워집니다.)
