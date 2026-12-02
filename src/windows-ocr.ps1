$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$engineType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$resultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$decoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$pixelFormat = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Foundation, ContentType=WindowsRuntime]
$alphaMode = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-WinRT($operation, [type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  return $task.GetAwaiter().GetResult()
}
$engine = $engineType::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  $language = $engineType::AvailableRecognizerLanguages | Select-Object -First 1
  if ($null -eq $language) { '{"ok":false,"reason":"no-language"}'; exit }
  $engine = $engineType::TryCreateFromLanguage($language)
}
if ($null -eq $engine) { '{"ok":false,"reason":"no-language"}'; exit }

$memory = [System.IO.MemoryStream]::new()
$stream = $null
$bitmap = $null
try {
  [Console]::OpenStandardInput().CopyTo($memory)
  $memory.Position = 0
  $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
  $decoder = Wait-WinRT ($decoderType::CreateAsync($stream)) $decoderType
  if ([Math]::Max($decoder.PixelWidth, $decoder.PixelHeight) -gt $engineType::MaxImageDimension) {
    '{"ok":false,"reason":"image-too-large"}'
    exit
  }
  $bitmap = Wait-WinRT ($decoder.GetSoftwareBitmapAsync($pixelFormat::Bgra8, $alphaMode::Ignore)) $bitmapType
  $result = Wait-WinRT ($engine.RecognizeAsync($bitmap)) $resultType
  $lines = @(foreach ($line in $result.Lines) {
    $words = @(foreach ($word in $line.Words) {
      $rect = $word.BoundingRect
      @{ text = $word.Text; x = $rect.X; y = $rect.Y; width = $rect.Width; height = $rect.Height }
    })
    @{ words = $words }
  })
  ConvertTo-Json -InputObject @{ ok = $true; lines = $lines } -Depth 6 -Compress
} finally {
  if ($null -ne $bitmap) { $bitmap.Dispose() }
  if ($null -ne $stream) { $stream.Dispose() }
  $memory.Dispose()
}
