import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';

const p = new Parser();
p.setLanguage(Java);

const src = `
package com.example.service;
import org.springframework.stereotype.Service;
import org.springframework.beans.factory.annotation.Autowired;

@Service
public class UserService {
  @Autowired
  private UserRepository userRepository;

  public User findById(Long id) {
    return userRepository.findById(id);
  }

  public void deleteUser(Long id) {
    userRepository.delete(id);
  }
}
`;

const tree = p.parse(src);
const root = tree.rootNode;

// 找包名
const pkgDecl = root.children.find(c => c.type === 'package_declaration');
console.log('package:', pkgDecl ? src.slice(pkgDecl.startIndex, pkgDecl.endIndex).replace(/^package\s+/, '').replace(/;$/, '').trim() : '(none)');

// 找类
const cls = root.children.find(c => c.type === 'class_declaration');
if (cls) {
  const nameNode = cls.children.find(c => c.type === 'identifier');
  console.log('class:', nameNode ? src.slice(nameNode.startIndex, nameNode.endIndex) : '?');

  // 找注解
  const annotations = cls.children.filter(c => c.type === 'marker_annotation' || c.type === 'annotation');
  for (const a of annotations) {
    console.log('annotation:', src.slice(a.startIndex, a.endIndex));
  }

  // 找方法
  const body = cls.children.find(c => c.type === 'class_body');
  if (body) {
    for (const member of body.children) {
      if (member.type === 'method_declaration') {
        const mname = member.children.find(c => c.type === 'identifier');
        console.log('method:', mname ? src.slice(mname.startIndex, mname.endIndex) : '?');
      }
      if (member.type === 'field_declaration') {
        const fieldAnnotations = member.children.filter(c => c.type === 'marker_annotation' || c.type === 'annotation');
        if (fieldAnnotations.length > 0) {
          console.log('field annotation:', src.slice(fieldAnnotations[0].startIndex, fieldAnnotations[0].endIndex));
        }
      }
    }
  }
}

console.log('\n✅ tree-sitter-java OK');
