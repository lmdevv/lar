Pod::Spec.new do |s|
  s.name           = 'HdrScreen'
  s.version        = '1.0.0'
  s.summary        = 'Whether the screen the Lar Movies app plays on shows HDR video, as AVFoundation says.'
  s.license        = 'MIT'
  s.author         = 'Lar Movies'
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
