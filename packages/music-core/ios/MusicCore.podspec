Pod::Spec.new do |s|
  s.name           = 'MusicCore'
  s.version        = '1.0.0'
  s.summary        = 'Remote playback commands and AirPlay audio route support for Lar Music on iOS and tvOS.'
  s.license        = 'MIT'
  s.author         = 'Lar Music'
  s.homepage       = 'https://github.com/lmdevv/lar'
  s.platforms      = { :ios => '17.0', :tvos => '17.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }
end
