export function toActionableErrorCode(error?: string): string | undefined {
  const message = error ?? '';
  if (message.includes('取得を中止しました')) return 'cancelled';
  if (message.includes('Receiving end does not exist')) return 'content-script-missing';
  if (message.includes('楽天証券のタブではありません') || message.includes('楽天証券のサイトではありません')) return 'not-rakuten-tab';
  if (message.includes('ターゲットタブが見つかりません') || message.includes('アクティブなタブが見つかりません')) return 'target-tab-missing';
  if (message.includes('タブの再読み込みがタイムアウトしました')) return 'tab-reload-timeout';
  if (message.includes('楽天証券のタブを開けませんでした')) return 'tab-open-failed';
  if (message.includes('ログインが完了しませんでした')) return 'login-required';
  if (message.includes('横取りなし')) return 'intercept-missing';
  if (message.includes('バックグラウンドサービスから応答がありません') || message.includes('不正なレスポンス形式')) return 'background-no-response';
  if (message.includes('Could not establish connection')) return 'connection-failed';
  if (message.includes('Extension context invalidated')) return 'extension-reload';
  if (message.includes('既に実行中です')) return 'already-running';
  if (message.includes('未対応の') || message.includes('セレクターが指定されていません')) return 'unsupported';
  if (
    message.includes('タイムアウト') ||
    message.includes('応答がありません') ||
    message.includes('要素が見つかりません') ||
    message.includes('クリックに失敗') ||
    message.includes('通信に失敗') ||
    message.includes('レスポンスがありません') ||
    message.includes('ステップ')
  ) {
    return 'step-timeout';
  }
  return undefined;
}

export function toActionableErrorMessage(error?: string, code?: string): string {
  const message = error ?? '';
  if (code === 'cancelled' || message.includes('取得を中止しました')) {
    return '取得を中止しました';
  }
  if (message.includes('もう一度お試しください') || message.includes('再読み込みして')) {
    return message;
  }
  if (message.includes('オプションを選択してください')) {
    return message;
  }
  if (
    code === 'content-script-missing' ||
    code === 'tab-reload-timeout' ||
    message.includes('Receiving end does not exist') ||
    message.includes('Could not establish connection. Receiving end')
  ) {
    return '楽天証券のタブを再読み込みしてから、もう一度お試しください。';
  }
  if (
    code === 'not-rakuten-tab' ||
    message.includes('楽天証券のサイトで使用してください') ||
    message.includes('楽天証券のタブではありません') ||
    message.includes('楽天証券のサイトではありません')
  ) {
    return '楽天証券のサイトで使用してください。楽天証券のタブを開いてからもう一度お試しください。';
  }
  if (
    code === 'target-tab-missing' ||
    message.includes('ターゲットタブが見つかりません') ||
    message.includes('アクティブなタブが見つかりません')
  ) {
    return '楽天証券のタブが見つかりませんでした。楽天証券のタブを開いたまま、もう一度お試しください。';
  }
  if (
    code === 'tab-open-failed' ||
    message.includes('楽天証券のタブを開けませんでした')
  ) {
    return '楽天証券のタブを開けませんでした。ポップアップのブロックを確認して、もう一度お試しください。';
  }
  if (
    code === 'login-required' ||
    message.includes('ログインが完了しませんでした')
  ) {
    return '楽天証券にログインしてから、もう一度お試しください。';
  }
  if (
    code === 'intercept-missing' ||
    message.includes('横取りなし')
  ) {
    return 'CSVの取得に失敗しました。楽天証券のタブを開いたまま、もう一度お試しください。';
  }
  if (
    code === 'background-no-response' ||
    message.includes('バックグラウンドサービスから応答がありません') ||
    message.includes('不正なレスポンス形式です')
  ) {
    return 'バックグラウンドサービスから応答がありませんでした。拡張機能を再読み込みしてから、もう一度お試しください。';
  }
  if (
    message.includes('Could not establish connection') ||
    message.includes('バックグラウンドサービスとの接続に失敗しました')
  ) {
    return 'バックグラウンドサービスとの接続に失敗しました。拡張機能を再読み込みしてから、もう一度お試しください。';
  }
  if (
    message.includes('Extension context invalidated') ||
    message.includes('拡張機能を再読み込みしてください')
  ) {
    return '拡張機能を再読み込みしてから、もう一度お試しください。';
  }
  if (
    code === 'already-running' ||
    message.includes('既に実行中です')
  ) {
    return 'ダウンロードが既に実行中です。しばらく待ってからもう一度お試しください。';
  }
  if (
    code === 'unsupported' ||
    message.includes('未対応の') ||
    message.includes('セレクターが指定されていません')
  ) {
    return '拡張機能を再読み込みしてから、もう一度お試しください。直らない場合は拡張機能の更新を確認してください。';
  }
  if (
    code === 'step-timeout' ||
    code === 'element-timeout' ||
    code === 'connection-failed' ||
    message.includes('message port closed') ||
    message.includes('message channel closed') ||
    message.includes('タイムアウトしました') ||
    message.includes('タイムアウト（') ||
    message.includes('応答がありません') ||
    message.includes('要素が見つかりません') ||
    message.includes('要素の問い合わせ') ||
    message.includes('クリックに失敗しました') ||
    message.includes('コンテンツスクリプトとの通信に失敗') ||
    message.includes('レスポンスがありません') ||
    message.includes('ステップ')
  ) {
    return 'ページの表示に時間がかかっています。楽天証券のタブを開いたまま、もう一度お試しください。';
  }
  if (!message) {
    return '取得に失敗しました。楽天証券のタブを開いたまま、もう一度お試しください。';
  }
  if (/https?:\/\//.test(message) || /[?&][^=\s]+=[^=\s]+/.test(message)) {
    return '取得に失敗しました。楽天証券のタブを開いたまま、もう一度お試しください。';
  }
  if (message.includes('予期しないエラー')) {
    const detail = message.replace(/^予期しないエラー[:：]?\s*/, '').replace(/^が発生しました[。、]?\s*/, '');
    const suffix = '予期しないエラーが発生しました。もう一度お試しください。直らない場合は拡張機能を再読み込みしてください。';
    if (/https?:\/\//.test(detail) || /[?&][^=\s]+=[^=\s]+/.test(detail)) {
      return suffix;
    }
    return detail && detail !== message ? `${suffix}（${detail}）` : suffix;
  }
  if (/https?:\/\//.test(message) || /[?&][^=\s]+=[^=\s]+/.test(message)) {
    return '取得に失敗しました。楽天証券のタブを開いたまま、もう一度お試しください。';
  }
  return `${message}。もう一度お試しください。`;
}
