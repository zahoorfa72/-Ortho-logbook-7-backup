require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'OrthoVoice'
  s.version        = package['version']
  s.summary        = 'Ortho Logbook voice notes (iOS speech recognition)'
  s.description    = 'Local Expo module: SFSpeechRecognizer voice notes with the same JS API as Android.'
  s.license        = 'MIT'
  s.author         = 'Ortho Logbook'
  s.homepage       = 'https://github.com/zahoorfa72/-Ortho-logbook-7-backup'
  s.platforms      = {
    :ios => '15.1',
    :tvos => '15.1'
  }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/zahoorfa72/-Ortho-logbook-7-backup' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
