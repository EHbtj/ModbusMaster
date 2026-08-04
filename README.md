# Modbus Master

PyWebview + Python backend の Modbus TCP/RTU マスタアプリです。

## セットアップ

```powershell
python -m pip install -r requirements.txt
python main.py
```

Windows では `run.bat` から通常起動、`debug-mode.bat` から開発者ツール付きで起動できます。
通信設定は画面右上の「設定」から開き、変更すると自動保存されます。

## 対応機能

- Modbus TCP: IPアドレス、ポート、スレーブID、タイムアウトをGUI設定
- Modbus RTU: 有効なCOMポート一覧、ボーレート、データビット、パリティ、ストップビットをGUI設定
- 手動実行: コイル、離散入力、保持レジスタ、入力レジスタの読み出し
- 手動実行: 単一/複数コイル、単一/複数保持レジスタの書き込み
- 周期ロギング: 読み出しポイントとスケールを登録し、`logs` フォルダにCSV保存
- プロット: ロギング中の数値データを、凡例で「グラフ1〜」に割り当てて任意に重ね/並べ表示（横軸に時刻目盛り）
- 通信コンソール: `pymodbus` の trace_packet で送受信バイト列をリアルタイム表示
- アドレス、アドレスベース、スレーブID、レジスタ書き込み値は 10進数と `0x` 付き16進数の両方に対応

## ビルド

exe 化:

```powershell
.\build-exe.bat
```

生成物は `dist\ModbusMaster.exe` です。Web UI と Font Awesome は exe に同梱され、`config.json` と `logs` フォルダも `dist` に用意されます。

インストーラ生成:

```powershell
.\build-installer.bat
```

64-bit 版 Inno Setup 7 が必要です。生成物は `installer\ModbusMasterSetup_<version>.exe` です。

バージョンは `ModbusMaster.iss` の `#define MyAppVersion` だけで管理します。
この値がウィンドウタイトルバーとインストーラのファイル名に反映されます
（ビルド時に `version.txt` を生成して exe に同梱しています）。

## 注意

アドレスベースの既定値は `0` です。設定画面で `40001` などに変更すると、機器資料の
アドレスをそのまま手動実行やロギングポイントへ入力できます。入力アドレスからベースを
引いた値が Modbus の実アドレスとして送信されます（ベース `40001`、入力 `40001` なら実アドレス `0`）。
`0x0A` のような16進数指定も使用できます。
