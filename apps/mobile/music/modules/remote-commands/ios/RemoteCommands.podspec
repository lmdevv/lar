Pod::Spec.new do |s|
  s.name           = 'RemoteCommands'
  s.version        = '1.0.0'
  s.summary        = 'The system playback commands, and headphones unplugged, for the Lar Music app.'
  s.license        = 'MIT'
  s.author         = 'Lar Music'
  s.homepage       = 'https://github.com/lmdevv/lar'
  s.platforms      = { :ios => '17.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }
end
