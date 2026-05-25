import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';

const p = new Parser();
p.setLanguage(Java);

const src = `@Service
public class UserService {
  @Autowired
  private UserRepository userRepository;
}`;

const tree = p.parse(src);

function printTree(node, indent = 0) {
  const text = node.childCount === 0 ? ` "${node.text.replace(/\n/g, '\\n').slice(0, 40)}"` : '';
  console.log(' '.repeat(indent * 2) + node.type + text);
  for (const child of node.children) {
    printTree(child, indent + 1);
  }
}

printTree(tree.rootNode);
