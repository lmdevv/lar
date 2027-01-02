Pod::Spec.new do |s|
  s.name           = 'FilmLoader'
  s.version        = '1.0.0'
  s.summary        = 'Loads the videos of Lar Photos piece by piece, as the server sends them.'
  s.license        = 'MIT'
  s.author         = 'Lar Photos'
  s.homepage       = 'https://github.com/lmdevv/lar'
  s.platforms      = { :ios => '17.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'ExpoVideo'

  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }
end
